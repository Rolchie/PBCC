const express = require('express');
const pool = require('../config/mysql');
const authenticateUser = require('../middleware/authMiddleware');

const router = express.Router();

const VALID_GRADES = new Set([
    ...Array.from(
        { length: 21 },
        (_, index) => (1 + index / 10).toFixed(1)
    ),
    '5.0',
    'INC',
    'DROPPED'
]);

const OFFERING_COLUMNS = `
    offering_id,
    subject_id,
    section_id,
    period_id,
    faculty_id,
    schedule,
    room,
    status
`;

const GRADE_COLUMNS = `
    grade_id,
    enrollment_id,
    grade,
    remarks,
    DATE_FORMAT(
        date_posted,
        '%Y-%m-%d'
    ) AS date_posted,
    status
`;

// ======================================================
// HELPER FUNCTIONS
// ======================================================

function parseId(value) {
    const id = Number(value);

    return Number.isSafeInteger(id) && id > 0
        ? id
        : null;
}

function normalizeRole(value) {
    return String(value || '')
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '');
}

function normalizeStatus(value) {
    return String(value || '')
        .trim()
        .toLowerCase();
}

function normalizeGrade(value) {
    const text = String(value ?? '')
        .trim()
        .toUpperCase();

    if (
        text === 'INC' ||
        text === 'DROPPED'
    ) {
        return text;
    }

    if (!/^\d+(?:\.\d+)?$/.test(text)) {
        return null;
    }

    const numeric = Number(text);

    if (!Number.isFinite(numeric)) {
        return null;
    }

    const normalized = numeric.toFixed(1);

    if (
        Math.abs(
            numeric - Number(normalized)
        ) > 0.000001
    ) {
        return null;
    }

    return VALID_GRADES.has(normalized)
        ? normalized
        : null;
}

function getGradeRemarks(grade) {
    if (grade === 'INC') return 'INC';

    if (grade === 'DROPPED') return 'Dropped';

    if (grade === '5.0') return 'Failed';

    if (VALID_GRADES.has(grade)) return 'Passed';

    return null;
}

function getGradeEquivalent(grade) {
    if (
        grade === 'INC' ||
        grade === 'DROPPED'
    ) {
        return null;
    }

    if (grade === '5.0') {
        return '74 and below';
    }

    if (grade === '1.0') {
        return '95 and above';
    }

    return String(
        95 - Math.round(
            (Number(grade) - 1) * 10
        )
    );
}

function fail(status, message) {
    const error = new Error(message);

    error.http = status;

    throw error;
}

function sendError(res, error, fallback) {
    if (error.http) {
        return res.status(error.http).json({
            message: error.message
        });
    }

    if (error.code === 'ER_DUP_ENTRY') {
        return res.status(409).json({
            message:
                'A grade record already exists. Refresh and try again.'
        });
    }

    if (
        error.code === 'ER_LOCK_DEADLOCK' ||
        error.code === 'ER_LOCK_WAIT_TIMEOUT'
    ) {
        return res.status(409).json({
            message:
                'Grade records are currently being updated. Refresh and try again.'
        });
    }

    console.error(
        'Faculty operation failed:',
        error.code || error.name
    );

    return res.status(500).json({
        message: fallback
    });
}

async function transaction(work) {
    const connection = await pool.getConnection();

    try {
        await connection.beginTransaction();

        const result = await work(connection);

        await connection.commit();

        return result;

    } catch (error) {
        await connection.rollback();
        throw error;

    } finally {
        connection.release();
    }
}

// ======================================================
// FACULTY AUTHENTICATION AND AUTHORIZATION
// ======================================================

async function loadFaculty(req, res, next) {
    try {
        const role = normalizeRole(
            req.user?.role
        );

        if (
            !['faculty', 'facultypersonnel']
                .includes(role)
        ) {
            return res.status(403).json({
                message: 'Faculty access is required.'
            });
        }

        const [rows] = await pool.execute(
            `SELECT
                faculty_id,
                user_id,
                employee_no,
                first_name,
                middle_name,
                last_name,
                department,
                email,
                status

             FROM faculty

             WHERE user_id = ?

             LIMIT 2`,
            [req.user.user_id]
        );

        if (rows.length === 0) {
            return res.status(403).json({
                message:
                    'No faculty record is linked to your account.'
            });
        }

        if (rows.length !== 1) {
            return res.status(409).json({
                message:
                    'Multiple faculty records are linked to this account.'
            });
        }

        const faculty = rows[0];

        if (
            normalizeStatus(faculty.status) !==
                'active'
        ) {
            return res.status(403).json({
                message:
                    'Your faculty record is not active.'
            });
        }

        req.faculty = faculty;

        next();

    } catch (error) {
        return sendError(
            res,
            error,
            'Unable to verify faculty access.'
        );
    }
}

router.use(
    authenticateUser,
    loadFaculty
);

// ======================================================
// AUTHORIZED SUBJECT OFFERING
// ======================================================

async function getAuthorizedOffering(
    req,
    offeringId,
    db = pool,
    lock = false
) {
    const [rows] = await db.execute(
        `SELECT ${OFFERING_COLUMNS}

         FROM subject_offerings

         WHERE offering_id = ?
           AND faculty_id = ?

         ${lock ? 'FOR UPDATE' : ''}`,
        [
            offeringId,
            req.faculty.faculty_id
        ]
    );

    return rows[0] || null;
}

// ======================================================
// FACULTY PROFILE
// GET /api/faculty/profile
// ======================================================

router.get('/profile', (req, res) => {
    return res.json({
        faculty: req.faculty
    });
});

// ======================================================
// ASSIGNED CLASSES
// GET /api/faculty/assigned-classes
// ======================================================

router.get('/assigned-classes', async (req, res) => {
    try {
        const [rows] = await pool.execute(
            `SELECT
                o.offering_id,
                o.subject_id,
                o.section_id,
                o.period_id,
                o.faculty_id,
                o.schedule,
                o.room,
                o.status,

                s.subject_id AS linked_subject_id,
                s.subject_code,
                s.subject_title,
                s.units,

                sec.section_id AS linked_section_id,
                sec.section_code,
                sec.year_level,

                p.period_id AS linked_period_id,
                p.school_year,
                p.semester,
                p.status AS period_status

             FROM subject_offerings o

             LEFT JOIN subjects s
                ON o.subject_id = s.subject_id

             LEFT JOIN sections sec
                ON o.section_id = sec.section_id

             LEFT JOIN academic_periods p
                ON o.period_id = p.period_id

             WHERE o.faculty_id = ?

             ORDER BY o.offering_id DESC`,
            [req.faculty.faculty_id]
        );

        const classes = rows.map(row => ({
            offering_id: row.offering_id,

            subject_id: row.subject_id,

            section_id: row.section_id,

            period_id: row.period_id,

            faculty_id: row.faculty_id,

            schedule: row.schedule,

            room: row.room,

            status: row.status,

            subject:
                row.linked_subject_id == null
                    ? null
                    : {
                        subject_id:
                            row.linked_subject_id,

                        subject_code:
                            row.subject_code,

                        subject_title:
                            row.subject_title,

                        units: row.units
                    },

            section:
                row.linked_section_id == null
                    ? null
                    : {
                        section_id:
                            row.linked_section_id,

                        section_code:
                            row.section_code,

                        year_level:
                            row.year_level
                    },

            academic_period:
                row.linked_period_id == null
                    ? null
                    : {
                        period_id:
                            row.linked_period_id,

                        school_year:
                            row.school_year,

                        semester:
                            row.semester,

                        status:
                            row.period_status
                    }
        }));

        return res.json({
            message:
                'Assigned classes retrieved successfully.',

            classes
        });

    } catch (error) {
        return sendError(
            res,
            error,
            'Unable to retrieve assigned classes.'
        );
    }
});

// ======================================================
// FACULTY GRADE SHEET
// GET /api/faculty/grade-sheet/:offeringId
// ======================================================

router.get('/grade-sheet/:offeringId', async (req, res) => {
    try {
        const offeringId = parseId(
            req.params.offeringId
        );

        if (!offeringId) {
            fail(
                400,
                'Invalid subject offering ID.'
            );
        }

        const offering = await getAuthorizedOffering(
            req,
            offeringId
        );

        if (!offering) {
            fail(
                404,
                'Assigned subject offering not found.'
            );
        }

        const [rows] = await pool.execute(
            `SELECT
                e.enrollment_id,

                s.student_id,
                s.student_no,
                s.first_name,
                s.middle_name,
                s.last_name,

                g.grade_id,
                g.grade,
                g.remarks,

                DATE_FORMAT(
                    g.date_posted,
                    '%Y-%m-%d'
                ) AS date_posted,

                g.status AS grade_status

             FROM enrollments e

             INNER JOIN subject_offerings o
                ON e.offering_id = o.offering_id

             LEFT JOIN students s
                ON e.student_id = s.student_id

             LEFT JOIN grades g
                ON e.enrollment_id = g.enrollment_id

             WHERE e.offering_id = ?
               AND e.status = 'enrolled'
               AND o.faculty_id = ?

             ORDER BY e.enrollment_id ASC`,
            [
                offeringId,
                req.faculty.faculty_id
            ]
        );

        const seen = new Set();

        for (const row of rows) {
            if (seen.has(row.enrollment_id)) {
                fail(
                    409,
                    'Duplicate grade records were found. Contact the administrator.'
                );
            }

            seen.add(row.enrollment_id);
        }

        const records = rows.map(row => ({
            enrollment_id:
                row.enrollment_id,

            student:
                row.student_id == null
                    ? null
                    : {
                        student_id:
                            row.student_id,

                        student_no:
                            row.student_no,

                        first_name:
                            row.first_name,

                        middle_name:
                            row.middle_name,

                        last_name:
                            row.last_name
                    },

            grade:
                row.grade_id == null
                    ? null
                    : {
                        grade_id:
                            row.grade_id,

                        enrollment_id:
                            row.enrollment_id,

                        grade:
                            row.grade,

                        remarks:
                            row.remarks,

                        date_posted:
                            row.date_posted,

                        status:
                            row.grade_status
                    }
        }));

        records.sort((a, b) => {
            const aName = [
                a.student?.last_name,
                a.student?.first_name
            ].filter(Boolean).join(' ');

            const bName = [
                b.student?.last_name,
                b.student?.first_name
            ].filter(Boolean).join(' ');

            return aName.localeCompare(bName);
        });

        return res.json({
            message:
                'Grade sheet retrieved successfully.',

            offering,

            records
        });

    } catch (error) {
        return sendError(
            res,
            error,
            'Unable to retrieve the grade sheet.'
        );
    }
});

// ======================================================
// SAVE OR UPDATE DRAFT GRADES
// PUT /api/faculty/grades/:enrollmentId
// ======================================================

router.put('/grades/:enrollmentId', async (req, res) => {
    try {
        const enrollmentId = parseId(
            req.params.enrollmentId
        );

        const grade = normalizeGrade(
            req.body?.grade
        );

        if (!enrollmentId || !grade) {
            fail(
                400,
                'Provide a valid enrollment ID and official PBCC grade.'
            );
        }

        const result = await transaction(
            async connection => {

                const [initialRows] =
                    await connection.execute(
                        `SELECT
                            enrollment_id,
                            offering_id,
                            status

                         FROM enrollments

                         WHERE enrollment_id = ?`,
                        [enrollmentId]
                    );

                const initialEnrollment =
                    initialRows[0];

                if (
                    !initialEnrollment ||

                    normalizeStatus(
                        initialEnrollment.status
                    ) !== 'enrolled'
                ) {
                    fail(
                        404,
                        'No eligible student subject record was found.'
                    );
                }

                // Lock the offering before modifying grades.

                const offering =
                    await getAuthorizedOffering(
                        req,
                        initialEnrollment.offering_id,
                        connection,
                        true
                    );

                if (!offering) {
                    fail(
                        403,
                        'You are not assigned to this subject.'
                    );
                }

                const [enrollments] =
                    await connection.execute(
                        `SELECT
                            enrollment_id,
                            offering_id,
                            status

                         FROM enrollments

                         WHERE enrollment_id = ?

                         FOR UPDATE`,
                        [enrollmentId]
                    );

                const enrollment = enrollments[0];

                if (
                    !enrollment ||

                    Number(enrollment.offering_id) !==
                        Number(offering.offering_id) ||

                    normalizeStatus(enrollment.status) !==
                        'enrolled'
                ) {
                    fail(
                        409,
                        'Enrollment information changed. Refresh and try again.'
                    );
                }

                const [existing] =
                    await connection.execute(
                        `SELECT ${GRADE_COLUMNS}

                         FROM grades

                         WHERE enrollment_id = ?

                         FOR UPDATE`,
                        [enrollmentId]
                    );

                if (existing.length > 1) {
                    fail(
                        409,
                        'Duplicate grade records were found. Contact the administrator.'
                    );
                }

                const existingGrade =
                    existing[0] || null;

                if (
                    existingGrade &&

                    normalizeStatus(existingGrade.status) !==
                        'draft'
                ) {
                    fail(
                        409,
                        'This grade is not a draft and cannot be edited here.'
                    );
                }

                const remarks =
                    getGradeRemarks(grade);

                let gradeId;

                if (existingGrade) {

                    gradeId =
                        existingGrade.grade_id;

                    await connection.execute(
                        `UPDATE grades

                         SET grade = ?,
                             remarks = ?,
                             status = 'draft',
                             date_posted = NULL

                         WHERE grade_id = ?
                           AND status = 'draft'`,
                        [
                            grade,
                            remarks,
                            gradeId
                        ]
                    );

                } else {

                    const [insert] =
                        await connection.execute(
                            `INSERT INTO grades (
                                enrollment_id,
                                grade,
                                remarks,
                                status,
                                date_posted
                             )

                             VALUES (
                                ?, ?, ?,
                                'draft',
                                NULL
                             )`,
                            [
                                enrollmentId,
                                grade,
                                remarks
                            ]
                        );

                    gradeId = insert.insertId;
                }

                const [grades] =
                    await connection.execute(
                        `SELECT ${GRADE_COLUMNS}

                         FROM grades

                         WHERE grade_id = ?`,
                        [gradeId]
                    );

                return grades[0];
            }
        );

        return res.json({
            message:
                'Draft grade saved successfully.',

            grade: result,

            numerical_equivalent:
                getGradeEquivalent(grade)
        });

    } catch (error) {
        return sendError(
            res,
            error,
            'Unable to save the draft grade.'
        );
    }
});

// ======================================================
// SUBMIT FACULTY GRADE SHEET
// POST /api/faculty/submit-grades/:offeringId
// ======================================================

router.post('/submit-grades/:offeringId', async (req, res) => {
    let connection;

    try {
        const offeringId = parseId(
            req.params.offeringId
        );

        if (!offeringId) {
            fail(
                400,
                'Invalid subject offering ID.'
            );
        }

        const offering = await getAuthorizedOffering(
            req,
            offeringId
        );

        if (!offering) {
            fail(
                404,
                'Assigned subject offering not found.'
            );
        }

        connection = await pool.getConnection();

        // The stored procedure manages its own transaction.

        await connection.query(
            'SET @submitted_count = NULL'
        );

        await connection.execute(
            `CALL submit_faculty_grade_sheet(
                ?,
                ?,
                @submitted_count
             )`,
            [
                offeringId,
                req.faculty.faculty_id
            ]
        );

        const [rows] = await connection.query(
            'SELECT @submitted_count AS submitted_count'
        );

        return res.json({
            message:
                'Grades submitted successfully. They are now locked for faculty editing and are awaiting validation.',

            offering_id: offeringId,

            submitted_count:
                Number(
                    rows[0].submitted_count
                ) || 0,

            status: 'submitted'
        });

    } catch (error) {

        const message = String(
            error.sqlMessage ||
            error.message ||
            ''
        );

        if (
            error.errno === 1644 &&
            /no enrolled students|valid draft grade|incomplete|not assigned/i
                .test(message)
        ) {
            return res.status(409).json({
                message
            });
        }

        return sendError(
            res,
            error,
            'Unable to submit the grade sheet.'
        );

    } finally {
        if (connection) {
            connection.release();
        }
    }
});

// ======================================================
// EXPORT ROUTER
// ======================================================

module.exports = router;