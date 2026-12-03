const express = require('express');
const pool = require('../config/mysql');
const authenticateUser = require('../middleware/authMiddleware');
const requireRole = require('../middleware/roleMiddleware');

const router = express.Router();

router.use(
    authenticateUser,
    requireRole('Program Office Personnel')
);

const STUDENT_COLUMNS = `
    student_id,
    user_id,
    student_no,
    first_name,
    middle_name,
    last_name,
    sex,
    DATE_FORMAT(birthdate, '%Y-%m-%d') AS birthdate,
    address,
    contact_number,
    email,
    program_id,
    curriculum_id,
    year_level,
    student_type,
    status
`;

const UNASSIGNED_STUDENT_COLUMNS = `
    student_id,
    student_no,
    first_name,
    middle_name,
    last_name,
    program_id,
    curriculum_id,
    year_level,
    student_type,
    status
`;

const SECTION_COLUMNS = `
    section_id,
    section_code,
    program_id,
    year_level,
    period_id,
    capacity,
    status
`;

const OFFERING_COLUMNS = `
    offering_id,
    subject_id,
    section_id,
    period_id,
    faculty_id,
    schedule,
    room,
    max_slots,
    status
`;

// =====================================================
// HELPER FUNCTIONS
// =====================================================

function parseId(value) {
    if (
        value === null ||
        value === undefined ||
        value === '' ||
        typeof value === 'boolean'
    ) {
        return null;
    }

    const number = Number(value);

    return Number.isSafeInteger(number) && number > 0
        ? number
        : null;
}

function normalizeTerm(value) {
    return String(value || '')
        .trim()
        .toLowerCase()
        .replace(/\s+/g, ' ');
}

function sameTerm(a, b) {
    return normalizeTerm(a) === normalizeTerm(b);
}

function placeholders(values) {
    return values.map(() => '?').join(', ');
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
            message: 'A conflicting record already exists.'
        });
    }

    console.error(
        'Program Office error:',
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

async function getAssignedProgramIds(
    userId,
    db = pool
) {
    const [rows] = await db.execute(
        `SELECT DISTINCT program_id
         FROM user_program_assignments
         WHERE user_id = ?
           AND status = 'active'`,
        [userId]
    );

    return rows
        .map(row => Number(row.program_id))
        .filter(
            id =>
                Number.isSafeInteger(id) &&
                id > 0
        );
}

// =====================================================
// PROGRAM ACCESS MIDDLEWARE
// =====================================================

router.use(async (req, res, next) => {
    try {
        const programIds = await getAssignedProgramIds(
            req.user.user_id
        );

        if (!programIds.length) {
            return res.status(403).json({
                message:
                    'Your account has no active program assignment. Contact the administrator.'
            });
        }

        req.assignedProgramIds = programIds;

        next();

    } catch (error) {
        return sendError(
            res,
            error,
            'Unable to verify your program access.'
        );
    }
});

async function findAuthorizedSection(
    sectionId,
    programIds,
    db = pool,
    lock = false
) {
    const [rows] = await db.execute(
        `SELECT ${SECTION_COLUMNS}
         FROM sections
         WHERE section_id = ?
         ${lock ? 'FOR UPDATE' : ''}`,
        [sectionId]
    );

    const section = rows[0];

    if (!section) {
        fail(404, 'Section not found.');
    }

    if (
        !programIds.includes(
            Number(section.program_id)
        )
    ) {
        fail(
            403,
            'You are not authorized to access this section.'
        );
    }

    return section;
}

// =====================================================
// STUDENT RECORDS
// =====================================================

router.get('/students', async (req, res) => {
    try {
        const programIds = req.assignedProgramIds;

        const [
            [assignedStudents],
            [unassignedStudents]
        ] = await Promise.all([
            pool.execute(
                `SELECT ${STUDENT_COLUMNS}
                 FROM students
                 WHERE program_id IN (
                     ${placeholders(programIds)}
                 )
                 ORDER BY student_id DESC`,
                programIds
            ),

            pool.execute(
                `SELECT ${UNASSIGNED_STUDENT_COLUMNS}
                 FROM students
                 WHERE program_id IS NULL
                   AND status = 'pending'
                 ORDER BY student_id DESC`
            )
        ]);

        const studentMap = new Map();

        for (const student of unassignedStudents) {
            studentMap.set(
                Number(student.student_id),
                student
            );
        }

        for (const student of assignedStudents) {
            studentMap.set(
                Number(student.student_id),
                student
            );
        }

        const students = [
            ...studentMap.values()
        ].sort(
            (a, b) =>
                Number(b.student_id) -
                Number(a.student_id)
        );

        return res.json({
            message:
                'Student records retrieved successfully.',

            students
        });

    } catch (error) {
        return sendError(
            res,
            error,
            'Failed to retrieve student records.'
        );
    }
});

// =====================================================
// ASSIGNED PROGRAMS
// =====================================================

router.get('/programs', async (req, res) => {
    try {
        const ids = req.assignedProgramIds;

        const [programs] = await pool.execute(
            `SELECT
                program_id,
                program_code,
                program_name,
                degree_level,
                status

             FROM programs

             WHERE program_id IN (
                 ${placeholders(ids)}
             )

             AND status = 'active'

             ORDER BY program_name`,
            ids
        );

        return res.json({
            message: 'Programs retrieved successfully.',
            programs
        });

    } catch (error) {
        return sendError(
            res,
            error,
            'Failed to retrieve programs.'
        );
    }
});

// =====================================================
// ASSIGNED CURRICULA
// =====================================================

router.get('/curricula', async (req, res) => {
    try {
        let programIds = req.assignedProgramIds;

        if (req.query.program_id !== undefined) {
            const programId = parseId(
                req.query.program_id
            );

            if (!programId) {
                fail(400, 'Invalid program ID.');
            }

            if (!programIds.includes(programId)) {
                fail(
                    403,
                    'You are not assigned to this program.'
                );
            }

            programIds = [programId];
        }

        const [curricula] = await pool.execute(
            `SELECT
                curriculum_id,
                program_id,
                curriculum_year,
                description,
                status

             FROM curricula

             WHERE program_id IN (
                 ${placeholders(programIds)}
             )

             AND status = 'active'

             ORDER BY curriculum_year DESC`,
            programIds
        );

        return res.json({
            message: 'Curricula retrieved successfully.',
            curricula
        });

    } catch (error) {
        return sendError(
            res,
            error,
            'Failed to retrieve curricula.'
        );
    }
});

// =====================================================
// APPROVED CURRICULUM SUBJECTS
// =====================================================

router.get('/curriculum-subjects', async (req, res) => {
    try {
        const curriculumId = parseId(
            req.query.curriculum_id
        );

        if (!curriculumId) {
            fail(
                400,
                'A valid curriculum ID is required.'
            );
        }

        const [curricula] = await pool.execute(
            `SELECT
                curriculum_id,
                program_id,
                curriculum_year,
                description,
                status

             FROM curricula

             WHERE curriculum_id = ?`,
            [curriculumId]
        );

        const curriculum = curricula[0];

        if (
            !curriculum ||
            normalizeTerm(curriculum.status) !== 'active'
        ) {
            fail(404, 'Active curriculum not found.');
        }

        if (
            !req.assignedProgramIds.includes(
                Number(curriculum.program_id)
            )
        ) {
            fail(
                403,
                'You are not authorized to view this curriculum.'
            );
        }

        const [rows] = await pool.execute(
            `SELECT
                cs.curriculum_id,
                cs.subject_id,
                cs.year_level,
                cs.semester,
                cs.is_required,

                s.subject_code,
                s.subject_title,
                s.units,
                s.status AS subject_status

             FROM curriculum_subjects cs

             INNER JOIN subjects s
                ON cs.subject_id = s.subject_id

             WHERE cs.curriculum_id = ?

             ORDER BY cs.year_level ASC`,
            [curriculumId]
        );

        const order = {
            'first semester': 1,
            'second semester': 2,
            summer: 3
        };

        const subjects = rows.map(row => ({
            ...row,

            is_required:
                Number(row.is_required) === 1,

            curriculum_subject_id:
                `${row.curriculum_id}-${row.subject_id}-${row.year_level}-${row.semester}`

        })).sort((a, b) => {
            const yearDifference =
                Number(a.year_level) -
                Number(b.year_level);

            if (yearDifference !== 0) {
                return yearDifference;
            }

            const termDifference =
                (order[normalizeTerm(a.semester)] || 99) -
                (order[normalizeTerm(b.semester)] || 99);

            if (termDifference !== 0) {
                return termDifference;
            }

            return String(a.subject_code).localeCompare(
                String(b.subject_code)
            );
        });

        return res.json({
            message: subjects.length
                ? 'Approved curriculum subjects retrieved successfully.'
                : 'No subjects are linked to this curriculum.',

            curriculum,
            subjects
        });

    } catch (error) {
        return sendError(
            res,
            error,
            'Failed to retrieve curriculum subjects.'
        );
    }
});

// =====================================================
// ACADEMIC PERIODS
// =====================================================

router.get('/academic-periods', async (req, res) => {
    try {
        const [periods] = await pool.execute(`
            SELECT
                period_id,
                school_year,
                semester,

                DATE_FORMAT(
                    start_date,
                    '%Y-%m-%d'
                ) AS start_date,

                DATE_FORMAT(
                    end_date,
                    '%Y-%m-%d'
                ) AS end_date,

                status

            FROM academic_periods

            ORDER BY school_year DESC
        `);

        const order = {
            'first semester': 1,
            'second semester': 2,
            summer: 3
        };

        periods.sort((a, b) => {
            const yearCompare =
                String(b.school_year).localeCompare(
                    String(a.school_year)
                );

            return (
                yearCompare ||

                (order[normalizeTerm(a.semester)] || 99) -
                (order[normalizeTerm(b.semester)] || 99)
            );
        });

        return res.json({ periods });

    } catch (error) {
        return sendError(
            res,
            error,
            'Failed to retrieve academic periods.'
        );
    }
});

// =====================================================
// VIEW SECTIONS
// =====================================================

router.get('/sections', async (req, res) => {
    try {
        const ids = req.assignedProgramIds;

        const parameters = [...ids];

        let periodCondition = '';

        if (req.query.period_id !== undefined) {
            const periodId = parseId(
                req.query.period_id
            );

            if (!periodId) {
                fail(400, 'Invalid academic period ID.');
            }

            periodCondition = 'AND period_id = ?';

            parameters.push(periodId);
        }

        const [sections] = await pool.execute(
            `SELECT ${SECTION_COLUMNS}

             FROM sections

             WHERE program_id IN (
                 ${placeholders(ids)}
             )

             ${periodCondition}

             ORDER BY year_level ASC`,
            parameters
        );

        sections.sort(
            (a, b) =>
                Number(a.year_level) -
                    Number(b.year_level) ||

                String(a.section_code).localeCompare(
                    String(b.section_code),
                    undefined,
                    { numeric: true }
                )
        );

        return res.json({ sections });

    } catch (error) {
        return sendError(
            res,
            error,
            'Failed to retrieve sections.'
        );
    }
});

// =====================================================
// CREATE SECTION
// =====================================================

router.post('/sections', async (req, res) => {
    try {
        const programId = parseId(
            req.body?.program_id
        );

        const periodId = parseId(
            req.body?.period_id
        );

        const yearLevel = parseId(
            req.body?.year_level
        );

        const capacity = parseId(
            req.body?.capacity
        );

        const letter = String(
            req.body?.section_letter || ''
        ).trim().toUpperCase();

        if (
            !programId ||
            !req.assignedProgramIds.includes(programId)
        ) {
            fail(
                403,
                'You are not assigned to this program.'
            );
        }

        if (
            !periodId ||
            !yearLevel ||
            yearLevel > 4 ||
            !capacity ||
            capacity > 500 ||
            !/^[A-Z]$/.test(letter)
        ) {
            fail(
                400,
                'Provide a valid academic period, year level (1–4), section letter (A–Z), and capacity (1–500).'
            );
        }

        const result = await transaction(
            async connection => {

                // Lock the program to serialize
                // section creation for that program.

                const [programs] =
                    await connection.execute(
                        `SELECT
                            program_id,
                            program_code,
                            status

                         FROM programs

                         WHERE program_id = ?

                         FOR UPDATE`,
                        [programId]
                    );

                const program = programs[0];

                if (
                    !program ||
                    normalizeTerm(program.status) !==
                        'active'
                ) {
                    fail(
                        400,
                        'The selected program is not active.'
                    );
                }

                const assignedIds =
                    await getAssignedProgramIds(
                        req.user.user_id,
                        connection
                    );

                if (!assignedIds.includes(programId)) {
                    fail(
                        403,
                        'You are not assigned to this program.'
                    );
                }

                const [periods] =
                    await connection.execute(
                        `SELECT period_id, status
                         FROM academic_periods
                         WHERE period_id = ?
                         FOR UPDATE`,
                        [periodId]
                    );

                const period = periods[0];

                if (
                    !period ||
                    normalizeTerm(period.status) !==
                        'active'
                ) {
                    fail(
                        400,
                        'Choose an active academic period.'
                    );
                }

                const programCode = String(
                    program.program_code || ''
                ).trim().toUpperCase();

                if (!/^[A-Z0-9-]+$/.test(programCode)) {
                    fail(
                        400,
                        'The program has no valid code.'
                    );
                }

                const sectionCode =
                    `${programCode} ${yearLevel}-${letter}`;

                if (sectionCode.length > 50) {
                    fail(
                        400,
                        'The generated section code is too long.'
                    );
                }

                const [existing] =
                    await connection.execute(
                        `SELECT section_id

                         FROM sections

                         WHERE program_id = ?
                           AND period_id = ?
                           AND section_code = ?

                         LIMIT 1

                         FOR UPDATE`,
                        [
                            programId,
                            periodId,
                            sectionCode
                        ]
                    );

                if (existing.length) {
                    fail(
                        409,
                        `${sectionCode} already exists for this academic period.`
                    );
                }

                const [insert] =
                    await connection.execute(
                        `INSERT INTO sections (
                            section_code,
                            program_id,
                            year_level,
                            period_id,
                            capacity,
                            status
                         )

                         VALUES (
                            ?, ?, ?, ?, ?, 'active'
                         )`,
                        [
                            sectionCode,
                            programId,
                            yearLevel,
                            periodId,
                            capacity
                        ]
                    );

                const [sections] =
                    await connection.execute(
                        `SELECT ${SECTION_COLUMNS}
                         FROM sections
                         WHERE section_id = ?`,
                        [insert.insertId]
                    );

                return {
                    message:
                        `${sectionCode} created successfully.`,

                    section: sections[0]
                };
            }
        );

        return res.status(201).json(result);

    } catch (error) {
        return sendError(
            res,
            error,
            'Failed to create section.'
        );
    }
});

// =====================================================
// VIEW SUBJECT LOADS FOR A SECTION
// =====================================================

router.get('/subject-loads', async (req, res) => {
    try {
        const sectionId = parseId(
            req.query.section_id
        );

        if (!sectionId) {
            fail(
                400,
                'A valid section ID is required.'
            );
        }

        const section = await findAuthorizedSection(
            sectionId,
            req.assignedProgramIds
        );

        const [rows] = await pool.execute(
            `SELECT
                o.offering_id,
                o.subject_id,
                o.section_id,
                o.period_id,
                o.faculty_id,
                o.schedule,
                o.room,
                o.max_slots,
                o.status,

                s.subject_id AS linked_subject_id,
                s.subject_code,
                s.subject_title,
                s.units

             FROM subject_offerings o

             LEFT JOIN subjects s
                ON o.subject_id = s.subject_id

             WHERE o.section_id = ?
               AND o.period_id = ?

             ORDER BY o.offering_id ASC`,
            [sectionId, section.period_id]
        );

        const offerings = rows.map(row => {
            const {
                linked_subject_id,
                subject_code,
                subject_title,
                units,
                ...offering
            } = row;

            return {
                ...offering,

                subject: linked_subject_id == null
                    ? null
                    : {
                        subject_id: linked_subject_id,
                        subject_code,
                        subject_title,
                        units
                    }
            };
        });

        return res.json({
            message:
                'Subject loads retrieved successfully.',

            section,
            offerings
        });

    } catch (error) {
        return sendError(
            res,
            error,
            'Failed to retrieve subject loads.'
        );
    }
});

// =====================================================
// ASSIGN APPROVED SUBJECTS TO A SECTION
// =====================================================

router.post('/subject-loads', async (req, res) => {
    try {
        const sectionId = parseId(
            req.body?.section_id
        );

        const rawIds = req.body?.subject_ids;

        if (
            !sectionId ||
            !Array.isArray(rawIds) ||
            !rawIds.length ||
            rawIds.length > 100
        ) {
            fail(
                400,
                'Select a valid section and at least one subject.'
            );
        }

        const subjectIds = rawIds.map(parseId);

        if (
            subjectIds.some(id => !id) ||

            new Set(subjectIds).size !==
                subjectIds.length
        ) {
            fail(
                400,
                'Subject IDs must be valid and cannot contain duplicates.'
            );
        }

        const result = await transaction(
            async connection => {

                const assignedIds =
                    await getAssignedProgramIds(
                        req.user.user_id,
                        connection
                    );

                const section =
                    await findAuthorizedSection(
                        sectionId,
                        assignedIds,
                        connection,
                        true
                    );

                if (
                    normalizeTerm(section.status) !==
                        'active'
                ) {
                    fail(
                        400,
                        'Only active sections can receive subjects.'
                    );
                }

                const [periods] =
                    await connection.execute(
                        `SELECT
                            period_id,
                            semester,
                            status

                         FROM academic_periods

                         WHERE period_id = ?

                         FOR UPDATE`,
                        [section.period_id]
                    );

                const period = periods[0];

                if (
                    !period ||
                    normalizeTerm(period.status) !==
                        'active'
                ) {
                    fail(
                        400,
                        'The academic period is not active.'
                    );
                }

                const [curricula] =
                    await connection.execute(
                        `SELECT curriculum_id

                         FROM curricula

                         WHERE program_id = ?
                           AND status = 'active'

                         FOR UPDATE`,
                        [section.program_id]
                    );

                if (!curricula.length) {
                    fail(
                        400,
                        'No active curriculum exists for this program.'
                    );
                }

                const curriculumIds =
                    curricula.map(
                        item => item.curriculum_id
                    );

                const [links] =
                    await connection.execute(
                        `SELECT
                            subject_id,
                            year_level,
                            semester

                         FROM curriculum_subjects

                         WHERE curriculum_id IN (
                             ${placeholders(curriculumIds)}
                         )

                         AND subject_id IN (
                             ${placeholders(subjectIds)}
                         )

                         AND year_level = ?

                         FOR UPDATE`,
                        [
                            ...curriculumIds,
                            ...subjectIds,
                            section.year_level
                        ]
                    );

                const allowedIds = new Set(
                    links.filter(
                        link => sameTerm(
                            link.semester,
                            period.semester
                        )
                    ).map(
                        link => Number(link.subject_id)
                    )
                );

                if (
                    subjectIds.some(
                        id => !allowedIds.has(id)
                    )
                ) {
                    fail(
                        400,
                        'Some selected subjects are not approved for this program, year level, and semester.'
                    );
                }

                const [subjects] =
                    await connection.execute(
                        `SELECT subject_id, status

                         FROM subjects

                         WHERE subject_id IN (
                             ${placeholders(subjectIds)}
                         )

                         FOR UPDATE`,
                        subjectIds
                    );

                const activeSubjectIds = new Set(
                    subjects.filter(
                        subject =>
                            normalizeTerm(subject.status) ===
                                'active'
                    ).map(
                        subject => Number(subject.subject_id)
                    )
                );

                if (
                    subjectIds.some(
                        id => !activeSubjectIds.has(id)
                    )
                ) {
                    fail(
                        400,
                        'One or more selected subjects are inactive or unavailable.'
                    );
                }

                const [existing] =
                    await connection.execute(
                        `SELECT subject_id

                         FROM subject_offerings

                         WHERE section_id = ?
                           AND period_id = ?

                           AND subject_id IN (
                               ${placeholders(subjectIds)}
                           )

                         FOR UPDATE`,
                        [
                            sectionId,
                            section.period_id,
                            ...subjectIds
                        ]
                    );

                if (existing.length) {
                    fail(
                        409,
                        'One or more selected subjects are already assigned to this section. Refresh and try again.'
                    );
                }

                const slots = Number(section.capacity);

                const maxSlots =
                    Number.isSafeInteger(slots) &&
                    slots > 0

                        ? slots
                        : null;

                const insertedIds = [];

                for (const subjectId of subjectIds) {

                    const [insert] =
                        await connection.execute(
                            `INSERT INTO subject_offerings (
                                subject_id,
                                section_id,
                                period_id,
                                faculty_id,
                                schedule,
                                room,
                                max_slots,
                                status
                             )

                             VALUES (
                                ?, ?, ?,
                                NULL, NULL, NULL,
                                ?, 'active'
                             )`,
                            [
                                subjectId,
                                sectionId,
                                section.period_id,
                                maxSlots
                            ]
                        );

                    insertedIds.push(
                        insert.insertId
                    );
                }

                const [offerings] =
                    await connection.execute(
                        `SELECT ${OFFERING_COLUMNS}

                         FROM subject_offerings

                         WHERE offering_id IN (
                             ${placeholders(insertedIds)}
                         )

                         ORDER BY offering_id ASC`,
                        insertedIds
                    );

                return {
                    message:
                        `${offerings.length} subject(s) assigned successfully to ${section.section_code}.`,

                    offerings
                };
            }
        );

        return res.status(201).json(result);

    } catch (error) {
        return sendError(
            res,
            error,
            'Failed to assign subjects to section.'
        );
    }
});

// =====================================================
// STUDENT ENROLLMENT AND LOAD PREPARATION ROUTES
// =====================================================

router.use(require('./studentLoadRoutes'));

// =====================================================
// EXPORT ROUTER
// =====================================================

module.exports = router;