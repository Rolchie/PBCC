const express = require('express');
const pool = require('../config/mysql');
const authenticateUser = require('../middleware/authMiddleware');

const router = express.Router();

// ======================================================
// AUTHENTICATION AND AUTHORIZATION
// ======================================================

router.use(authenticateUser);

router.use((req, res, next) => {
    const role = String(req.user?.role || '')
        .trim()
        .toLowerCase()
        .replace(/[\s_-]/g, '');

    if (role !== 'student') {
        return res.status(403).json({
            message: 'Student access only.'
        });
    }

    next();
});

// ======================================================
// HELPER FUNCTIONS
// ======================================================

function normalize(value) {
    return String(value ?? '')
        .trim()
        .toLowerCase();
}

function semesterRank(value) {
    const semester = normalize(value);

    if (
        semester.includes('first') ||
        semester === '1'
    ) {
        return 1;
    }

    if (
        semester.includes('second') ||
        semester === '2'
    ) {
        return 2;
    }

    if (
        semester.includes('summer') ||
        semester.includes('midyear')
    ) {
        return 3;
    }

    return 4;
}

function fail(status, message) {
    const error = new Error(message);

    error.http = status;

    throw error;
}

function sendError(res, error, message) {
    if (error.http) {
        return res.status(error.http).json({
            message: error.message
        });
    }

    console.error(
        'Student portal error:',
        error.code || error.name
    );

    return res.status(500).json({
        message
    });
}

// ======================================================
// RETRIEVE AUTHENTICATED STUDENT
// ======================================================

async function getStudent(req) {
    const [students] = await pool.execute(
        `SELECT
            student_id,
            student_no,
            curriculum_id,
            program_id,
            year_level

         FROM students

         WHERE user_id = ?

         LIMIT 2`,
        [req.user.user_id]
    );

    if (students.length === 0) {
        fail(
            404,
            'No student record is linked to this account.'
        );
    }

    if (students.length !== 1) {
        fail(
            409,
            'Multiple student records are linked to this account.'
        );
    }

    return students[0];
}

// ======================================================
// RETRIEVE STUDENT ACADEMIC DATA
// ======================================================

async function getAcademicData(student) {
    const [rows] = await pool.execute(
        `SELECT
            e.enrollment_id,
            e.offering_id,
            e.status,

            o.offering_id AS linked_offering_id,
            o.subject_id,
            o.period_id,
            o.faculty_id,

            s.subject_id AS linked_subject_id,
            s.subject_code,
            s.subject_title,
            s.units,

            p.period_id AS linked_period_id,
            p.school_year,
            p.semester

         FROM enrollments e

         LEFT JOIN subject_offerings o
            ON e.offering_id = o.offering_id

         LEFT JOIN subjects s
            ON o.subject_id = s.subject_id

         LEFT JOIN academic_periods p
            ON o.period_id = p.period_id

         WHERE e.student_id = ?`,
        [student.student_id]
    );

    const enrollments = [];
    const offeringById = new Map();
    const subjectById = new Map();
    const periodById = new Map();

    for (const row of rows) {

        enrollments.push({
            enrollment_id:
                row.enrollment_id,

            offering_id:
                row.offering_id,

            status:
                row.status
        });

        if (row.linked_offering_id != null) {
            offeringById.set(
                row.linked_offering_id,
                {
                    offering_id:
                        row.linked_offering_id,

                    subject_id:
                        row.subject_id,

                    period_id:
                        row.period_id,

                    faculty_id:
                        row.faculty_id
                }
            );
        }

        if (row.linked_subject_id != null) {
            subjectById.set(
                row.linked_subject_id,
                {
                    subject_id:
                        row.linked_subject_id,

                    subject_code:
                        row.subject_code,

                    subject_title:
                        row.subject_title,

                    units:
                        row.units
                }
            );
        }

        if (row.linked_period_id != null) {
            periodById.set(
                row.linked_period_id,
                {
                    period_id:
                        row.linked_period_id,

                    school_year:
                        row.school_year,

                    semester:
                        row.semester
                }
            );
        }
    }

    const periods = [
        ...periodById.values()
    ];

    // Sort academic periods from newest to oldest.

    periods.sort((a, b) => {

        const yearA = Number(
            String(a.school_year || '')
                .match(/\d{4}/)?.[0] || 0
        );

        const yearB = Number(
            String(b.school_year || '')
                .match(/\d{4}/)?.[0] || 0
        );

        if (yearA !== yearB) {
            return yearB - yearA;
        }

        return (
            semesterRank(b.semester) -
            semesterRank(a.semester)
        );
    });

    return {
        enrollments,

        offerings:
            [...offeringById.values()],

        periods,

        subjects:
            [...subjectById.values()],

        offeringById,

        subjectById,

        periodById
    };
}

// ======================================================
// REGULAR AND IRREGULAR LOAD CLASSIFICATION
// ======================================================

async function getLoadClassifications(
    student,
    academicData
) {
    const result = new Map();

    if (
        !student.curriculum_id ||
        !student.year_level
    ) {
        return result;
    }

    const [curriculum] = await pool.execute(
        `SELECT
            subject_id,
            year_level,
            semester,
            is_required

         FROM curriculum_subjects

         WHERE curriculum_id = ?`,
        [student.curriculum_id]
    );

    for (const period of academicData.periods) {

        const prescribedRows = curriculum.filter(
            row =>
                Number(row.year_level) ===
                    Number(student.year_level) &&

                normalize(row.semester) ===
                    normalize(period.semester)
        );

        // MySQL BOOLEAN values are returned as 1 or 0.

        const requiredIds = new Set(
            prescribedRows
                .filter(
                    row =>
                        Number(row.is_required) === 1
                )
                .map(
                    row =>
                        Number(row.subject_id)
                )
        );

        const allowedIds = new Set(
            prescribedRows.map(
                row =>
                    Number(row.subject_id)
            )
        );

        const enrolledIds = new Set(
            academicData.enrollments

                .filter(enrollment => {

                    const offering =
                        academicData.offeringById.get(
                            enrollment.offering_id
                        );

                    return (
                        offering?.period_id ===
                            period.period_id &&

                        normalize(enrollment.status) ===
                            'enrolled'
                    );
                })

                .map(enrollment =>
                    academicData.offeringById.get(
                        enrollment.offering_id
                    )?.subject_id
                )

                .filter(id => id != null)

                .map(Number)
        );

        if (
            prescribedRows.length === 0 ||
            requiredIds.size === 0
        ) {
            result.set(
                period.period_id,
                'Not determined'
            );

            continue;
        }

        const missingRequired =
            [...requiredIds].some(
                id => !enrolledIds.has(id)
            );

        const outsideCurriculum =
            [...enrolledIds].some(
                id => !allowedIds.has(id)
            );

        result.set(
            period.period_id,

            missingRequired || outsideCurriculum
                ? 'Irregular'
                : 'Regular'
        );
    }

    return result;
}

// ======================================================
// STUDENT ACADEMIC PERIODS
// GET /api/student/periods
// ======================================================

router.get('/periods', async (req, res) => {
    try {
        const student = await getStudent(req);

        const academicData =
            await getAcademicData(student);

        return res.json({
            student_no:
                student.student_no,

            periods:
                academicData.periods.map(period => ({
                    ...period,

                    label:
                        `${period.school_year} ${period.semester}`
                }))
        });

    } catch (error) {
        return sendError(
            res,
            error,
            'Unable to retrieve enrolled academic periods.'
        );
    }
});

// ======================================================
// STUDENT ENROLLED SUBJECTS
// GET /api/student/subjects
// ======================================================

router.get('/subjects', async (req, res) => {
    try {
        const student = await getStudent(req);

        const academicData =
            await getAcademicData(student);

        const classifications =
            await getLoadClassifications(
                student,
                academicData
            );

        const subjects =
            academicData.enrollments

                // Only officially enrolled subjects
                // are visible to students.

                .filter(
                    enrollment =>
                        normalize(enrollment.status) ===
                            'enrolled'
                )

                .map(enrollment => {

                    const offering =
                        academicData.offeringById.get(
                            enrollment.offering_id
                        );

                    const subject = offering
                        ? academicData.subjectById.get(
                            offering.subject_id
                        )
                        : null;

                    return {
                        enrollment_id:
                            enrollment.enrollment_id,

                        offering_id:
                            enrollment.offering_id,

                        period_id:
                            offering?.period_id ?? null,

                        subject_code:
                            subject?.subject_code || '—',

                        subject_title:
                            subject?.subject_title || '—',

                        units:
                            subject?.units ?? null,

                        faculty_id:
                            offering?.faculty_id ?? null,

                        load_status:
                            offering

                                ? classifications.get(
                                    offering.period_id
                                ) || 'Not determined'

                                : 'Not determined'
                    };
                });

        subjects.sort(
            (a, b) =>
                a.subject_code.localeCompare(
                    b.subject_code
                )
        );

        return res.json({
            student_no:
                student.student_no,

            subjects
        });

    } catch (error) {
        return sendError(
            res,
            error,
            'Unable to retrieve enrolled subjects.'
        );
    }
});

// ======================================================
// STUDENT RELEASED GRADES
// GET /api/student/grades
// ======================================================

// Only released grades are visible to students.
// Draft and submitted grades must remain hidden.

router.get('/grades', async (req, res) => {
    try {
        const student = await getStudent(req);

        const [grades] = await pool.execute(
            `SELECT
                g.enrollment_id,

                o.period_id,

                COALESCE(
                    NULLIF(s.subject_code, ''),
                    '—'
                ) AS subject_code,

                COALESCE(
                    NULLIF(s.subject_title, ''),
                    '—'
                ) AS subject_title,

                s.units,

                g.grade,

                g.remarks,

                DATE_FORMAT(
                    g.date_posted,
                    '%Y-%m-%d'
                ) AS date_posted

             FROM grades g

             INNER JOIN enrollments e
                ON g.enrollment_id = e.enrollment_id

             LEFT JOIN subject_offerings o
                ON e.offering_id = o.offering_id

             LEFT JOIN subjects s
                ON o.subject_id = s.subject_id

             WHERE e.student_id = ?
               AND g.status = 'released'`,
            [student.student_id]
        );

        grades.sort(
            (a, b) =>
                a.subject_code.localeCompare(
                    b.subject_code
                )
        );

        return res.json({
            student_no:
                student.student_no,

            grades
        });

    } catch (error) {
        return sendError(
            res,
            error,
            'Unable to retrieve released grades.'
        );
    }
});

// ======================================================
// EXPORT ROUTER
// ======================================================

module.exports = router;