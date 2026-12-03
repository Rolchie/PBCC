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
        .replace(/[\s_-]+/g, '');

    if (!['registrar', 'registrarpersonnel'].includes(role)) {
        return res.status(403).json({
            message: 'Registrar access is required.'
        });
    }

    next();
});

// ======================================================
// HELPERS
// ======================================================

function norm(value) {
    return String(value ?? '').trim().toLowerCase();
}

function validId(value) {
    const number = Number(value);

    return Number.isSafeInteger(number) && number > 0
        ? number
        : null;
}

function fullName(student) {
    return [
        student.first_name,
        student.middle_name,
        student.last_name
    ].filter(Boolean).join(' ');
}

function fail(status, message, extra = {}) {
    const error = new Error(message);

    error.http = status;
    error.extra = extra;

    throw error;
}

function sendError(res, error, fallback) {
    if (!error.http) {
        console.error(
            'Registrar error:',
            error.code || error.name
        );
    }

    return res.status(error.http || 500).json({
        message: error.http
            ? error.message
            : fallback,

        ...(error.extra || {})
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
// CURRICULUM VALIDATION
// ======================================================

async function getCompatibleCurricula(
    programId,
    subjectIds,
    officialCurriculumId = null,
    db = pool
) {
    const ids = [...new Set(subjectIds.map(Number))];

    if (!programId || !ids.length) {
        return [];
    }

    const placeholders = ids.map(() => '?').join(', ');

    const parameters = [programId];

    let officialCondition = '';

    if (officialCurriculumId) {
        officialCondition = 'AND c.curriculum_id = ?';

        parameters.push(officialCurriculumId);
    }

    parameters.push(...ids, ids.length);

    const [curricula] = await db.execute(
        `SELECT
            c.curriculum_id,
            c.program_id,
            c.curriculum_year,
            c.description,
            c.status

         FROM curricula c

         WHERE c.program_id = ?
           AND c.status = 'active'

           ${officialCondition}

           AND (
               SELECT COUNT(DISTINCT cs.subject_id)
               FROM curriculum_subjects cs
               WHERE cs.curriculum_id = c.curriculum_id
                 AND cs.subject_id IN (${placeholders})
           ) = ?

         ORDER BY c.curriculum_year DESC`,
        parameters
    );

    return curricula;
}

// ======================================================
// BUILD ENROLLMENT GROUPS
// ======================================================

async function buildEnrollmentGroups(
    db = pool,
    studentId = null,
    periodId = null,
    lock = false
) {
    const conditions = [
        "e.status IN ('pending', 'enrolled')"
    ];

    const parameters = [];

    if (studentId !== null) {
        conditions.push('e.student_id = ?');
        parameters.push(studentId);
    }

    if (periodId !== null) {
        conditions.push('o.period_id = ?');
        parameters.push(periodId);
    }

    const [rows] = await db.execute(
        `SELECT
            e.enrollment_id,
            e.student_id,
            e.offering_id,

            DATE_FORMAT(
                e.enrollment_date,
                '%Y-%m-%d'
            ) AS enrollment_date,

            e.status AS enrollment_status,

            s.student_no,
            s.first_name,
            s.middle_name,
            s.last_name,
            s.email,
            s.year_level,
            s.student_type,
            s.status AS student_status,

            s.program_id AS official_program_id,
            s.curriculum_id AS official_curriculum_id,

            COALESCE(
                sec.program_id,
                s.program_id
            ) AS program_id,

            p.program_code,
            p.program_name,
            p.status AS program_status,

            o.period_id,
            ap.school_year,
            ap.semester,
            ap.status AS period_status,

            o.section_id,
            sec.section_code,
            sec.year_level AS section_year_level,
            sec.period_id AS section_period_id,
            sec.status AS section_status,

            o.subject_id,
            o.status AS offering_status,

            sub.subject_code,
            sub.subject_title,
            sub.units

         FROM enrollments e

         INNER JOIN students s
            ON e.student_id = s.student_id

         INNER JOIN subject_offerings o
            ON e.offering_id = o.offering_id

         LEFT JOIN subjects sub
            ON o.subject_id = sub.subject_id

         LEFT JOIN sections sec
            ON o.section_id = sec.section_id

         LEFT JOIN academic_periods ap
            ON o.period_id = ap.period_id

         LEFT JOIN programs p
            ON p.program_id = COALESCE(
                sec.program_id,
                s.program_id
            )

         WHERE ${conditions.join(' AND ')}

         ORDER BY e.enrollment_id DESC

         ${lock ? 'FOR UPDATE' : ''}`,
        parameters
    );

    const groups = new Map();

    for (const row of rows) {
        const key = [
            row.student_id,
            row.period_id,
            row.section_id,
            norm(row.enrollment_status)
        ].join(':');

        if (!groups.has(key)) {
            groups.set(key, {
                group_id: key,

                student_id: row.student_id,
                student_no: row.student_no,
                student_name: fullName(row),
                email: row.email,

                year_level: row.year_level,
                student_type: row.student_type,
                student_status: row.student_status,

                official_program_id:
                    row.official_program_id,

                official_curriculum_id:
                    row.official_curriculum_id,

                is_unassigned:
                    row.official_program_id == null,

                program_id: row.program_id,
                program_code: row.program_code || '—',
                program_name: row.program_name || '—',
                program_status: row.program_status || '',

                period_id: row.period_id,
                school_year: row.school_year || '—',
                semester: row.semester || '—',
                period_status: row.period_status || '',

                section_id: row.section_id,
                section_code: row.section_code || '—',
                section_year_level: row.section_year_level,
                section_period_id: row.section_period_id,
                section_status: row.section_status || '',

                status: row.enrollment_status,

                subjects: [],
                subject_count: 0,
                total_units: 0,
                enrollment_ids: []
            });
        }

        const group = groups.get(key);

        group.subjects.push({
            enrollment_id: row.enrollment_id,
            offering_id: row.offering_id,
            subject_id: row.subject_id,

            subject_code:
                row.subject_code || '—',

            subject_title:
                row.subject_title || 'Unknown Subject',

            units: Number(row.units || 0),

            offering_status: row.offering_status,
            status: row.enrollment_status,
            enrollment_date: row.enrollment_date
        });

        group.enrollment_ids.push(row.enrollment_id);

        group.subject_count += 1;
        group.total_units += Number(row.units || 0);
    }

    return [...groups.values()].map(group => ({
        ...group,

        subjects: group.subjects.sort(
            (a, b) =>
                String(a.subject_code).localeCompare(
                    String(b.subject_code),
                    undefined,
                    { numeric: true }
                )
        )
    }));
}

// ======================================================
// REGISTRAR DASHBOARD
// GET /api/registrar/dashboard
// ======================================================

router.get('/dashboard', async (req, res) => {
    try {
        const [
            groups,
            [studentRows],
            [periods]
        ] = await Promise.all([
            buildEnrollmentGroups(),

            pool.execute(
                'SELECT COUNT(*) AS total FROM students'
            ),

            pool.execute(
                `SELECT
                    period_id,
                    school_year,
                    semester,
                    status

                 FROM academic_periods

                 WHERE status = 'active'

                 ORDER BY period_id DESC

                 LIMIT 1`
            )
        ]);

        const pending = groups.filter(
            group => norm(group.status) === 'pending'
        );

        const confirmed = groups.filter(
            group => norm(group.status) === 'enrolled'
        );

        return res.json({
            pending_reviews: pending.length,

            confirmed_enrollments: confirmed.length,

            student_records:
                Number(studentRows[0].total),

            active_period: periods[0] || null,

            recent_pending: pending.slice(0, 5)
        });

    } catch (error) {
        return sendError(
            res,
            error,
            'Unable to load registrar dashboard.'
        );
    }
});

// ======================================================
// PENDING ENROLLMENT REVIEWS
// ======================================================

router.get('/enrollment-reviews', async (req, res) => {
    try {
        const groups = await buildEnrollmentGroups();

        return res.json({
            reviews: groups.filter(
                group => norm(group.status) === 'pending'
            )
        });

    } catch (error) {
        return sendError(
            res,
            error,
            'Unable to load enrollment reviews.'
        );
    }
});

// ======================================================
// AVAILABLE CURRICULA
// ======================================================

router.get(
    '/enrollment-reviews/curricula',
    async (req, res) => {
        try {
            const studentId =
                validId(req.query.student_id);

            const periodId =
                validId(req.query.period_id);

            const sectionId =
                validId(req.query.section_id);

            if (!studentId || !periodId || !sectionId) {
                fail(
                    400,
                    'Valid student, period and section are required.'
                );
            }

            const groups = await buildEnrollmentGroups(
                pool,
                studentId,
                periodId
            );

            const group = groups.find(
                item =>
                    Number(item.section_id) === sectionId &&
                    norm(item.status) === 'pending'
            );

            if (!group) {
                fail(
                    404,
                    'Pending enrollment was not found.'
                );
            }

            const curricula =
                await getCompatibleCurricula(
                    group.program_id,

                    group.subjects.map(
                        subject => subject.subject_id
                    ),

                    group.official_curriculum_id
                );

            return res.json({
                student_id: studentId,

                program_id: group.program_id,

                official_curriculum_id:
                    group.official_curriculum_id,

                curricula,

                requires_selection:
                    curricula.length > 1,

                suggested_curriculum_id:
                    curricula.length === 1
                        ? curricula[0].curriculum_id
                        : null
            });

        } catch (error) {
            return sendError(
                res,
                error,
                'Unable to retrieve compatible curricula.'
            );
        }
    }
);

// ======================================================
// CONFIRMED ENROLLMENT RECORDS
// ======================================================

router.get('/enrollment-records', async (req, res) => {
    try {
        const groups = await buildEnrollmentGroups();

        return res.json({
            records: groups.filter(
                group => norm(group.status) === 'enrolled'
            )
        });

    } catch (error) {
        return sendError(
            res,
            error,
            'Unable to load enrollment records.'
        );
    }
});

// ======================================================
// STUDENT RECORDS
// ======================================================

router.get('/students', async (req, res) => {
    try {
        const [students] = await pool.execute(`
            SELECT
                s.student_id,
                s.student_no,
                s.first_name,
                s.middle_name,
                s.last_name,
                s.email,
                s.program_id,
                s.curriculum_id,
                s.year_level,
                s.student_type,
                s.status,

                p.program_code,
                p.program_name,

                c.curriculum_year,

                c.description AS curriculum_description

            FROM students s

            LEFT JOIN programs p
                ON s.program_id = p.program_id

            LEFT JOIN curricula c
                ON s.curriculum_id = c.curriculum_id

            ORDER BY
                s.last_name IS NULL,
                s.last_name ASC,
                s.student_id ASC
        `);

        return res.json({
            students: students.map(student => ({
                ...student,

                student_name:
                    fullName(student),

                program_code:
                    student.program_code || '—',

                program_name:
                    student.program_name || 'Not assigned',

                curriculum_year:
                    student.curriculum_year || null,

                curriculum_description:
                    student.curriculum_description || null
            }))
        });

    } catch (error) {
        return sendError(
            res,
            error,
            'Unable to load student records.'
        );
    }
});

// ======================================================
// CONFIRM STUDENT ENROLLMENT
// ======================================================

router.post(
    '/enrollment-reviews/confirm',
    async (req, res) => {
        try {
            const {
                student_id,
                period_id,
                section_id,
                curriculum_id
            } = req.body || {};

            const studentId = validId(student_id);
            const periodId = validId(period_id);
            const sectionId = validId(section_id);

            const requestedCurriculumId =
                validId(curriculum_id);

            if (!studentId || !periodId || !sectionId) {
                fail(
                    400,
                    'Valid student, period and section are required.'
                );
            }

            if (
                curriculum_id != null &&
                curriculum_id !== '' &&
                !requestedCurriculumId
            ) {
                fail(400, 'Invalid curriculum selection.');
            }

            const result = await transaction(
                async connection => {

                    // Lock the student profile.

                    const [students] =
                        await connection.execute(
                            `SELECT student_id
                             FROM students
                             WHERE student_id = ?
                             FOR UPDATE`,
                            [studentId]
                        );

                    if (!students.length) {
                        fail(404, 'Student record not found.');
                    }

                    const groups =
                        await buildEnrollmentGroups(
                            connection,
                            studentId,
                            periodId,
                            true
                        );

                    const pendingGroups = groups.filter(
                        group =>
                            norm(group.status) === 'pending'
                    );

                    if (!pendingGroups.length) {
                        fail(
                            409,
                            'No pending enrollment remains. Refresh the page.'
                        );
                    }

                    if (
                        groups.some(
                            group =>
                                Number(group.section_id) !==
                                sectionId
                        )
                    ) {
                        fail(
                            409,
                            'The student has subjects in multiple sections. Resolve the conflict before confirmation.'
                        );
                    }

                    const group = pendingGroups.find(
                        item =>
                            Number(item.section_id) ===
                            sectionId
                    );

                    if (
                        !group ||
                        !group.enrollment_ids.length
                    ) {
                        fail(
                            404,
                            'Pending subject load was not found.'
                        );
                    }

                    // Validate academic period.

                    if (norm(group.period_status) !== 'active') {
                        fail(
                            400,
                            'Enrollment cannot be confirmed for an inactive academic period.'
                        );
                    }

                    // Validate student information.

                    const yearLevel =
                        validId(group.year_level);

                    const studentType =
                        String(group.student_type || '').trim();

                    if (!yearLevel) {
                        fail(
                            400,
                            'Student has no recorded year level.'
                        );
                    }

                    if (!studentType) {
                        fail(
                            400,
                            'Student has no recorded student type.'
                        );
                    }

                    if (
                        !['pending', 'active'].includes(
                            norm(group.student_status)
                        )
                    ) {
                        fail(
                            409,
                            'Student status does not permit enrollment confirmation.'
                        );
                    }

                    // Validate section.

                    if (norm(group.section_status) !== 'active') {
                        fail(
                            400,
                            'The selected section is inactive.'
                        );
                    }

                    if (
                        Number(group.section_period_id) !==
                        periodId
                    ) {
                        fail(
                            409,
                            'Section does not belong to the selected academic period.'
                        );
                    }

                    if (
                        Number(group.section_year_level) !==
                        yearLevel
                    ) {
                        fail(
                            409,
                            'Section year level does not match the student year level.'
                        );
                    }

                    // Determine the official program.

                    const programId =
                        validId(group.program_id);

                    if (!programId) {
                        fail(
                            400,
                            'Unable to determine the selected program.'
                        );
                    }

                    if (norm(group.program_status) !== 'active') {
                        fail(
                            400,
                            'The selected program is inactive.'
                        );
                    }

                    const officialProgramId =
                        validId(group.official_program_id);

                    if (
                        officialProgramId &&
                        officialProgramId !== programId
                    ) {
                        fail(
                            409,
                            'The prepared enrollment does not match the official student program.'
                        );
                    }

                    if (
                        !officialProgramId &&
                        norm(group.student_status) !== 'pending'
                    ) {
                        fail(
                            409,
                            'An unassigned student must have pending status.'
                        );
                    }

                    // Validate subject offerings.

                    if (
                        group.subjects.some(
                            subject =>
                                norm(subject.offering_status) !==
                                'active'
                        )
                    ) {
                        fail(
                            409,
                            'One or more subject offerings are inactive.'
                        );
                    }

                    const subjectIds = groups
                        .flatMap(item => item.subjects)
                        .map(subject => Number(subject.subject_id));

                    if (
                        new Set(subjectIds).size !==
                        subjectIds.length
                    ) {
                        fail(
                            409,
                            'Duplicate subjects exist in this enrollment.'
                        );
                    }

                    // Determine the official curriculum.

                    const officialCurriculumId =
                        validId(group.official_curriculum_id);

                    if (
                        officialCurriculumId &&
                        requestedCurriculumId &&
                        officialCurriculumId !==
                            requestedCurriculumId
                    ) {
                        fail(
                            409,
                            'The selected curriculum does not match the official student curriculum.'
                        );
                    }

                    const compatibleCurricula =
                        await getCompatibleCurricula(
                            programId,
                            subjectIds,
                            officialCurriculumId,
                            connection
                        );

                    if (!compatibleCurricula.length) {
                        fail(
                            409,
                            'No active curriculum matches the prepared subject load.'
                        );
                    }

                    let selectedCurriculum = null;

                    const effectiveCurriculumId =
                        officialCurriculumId ||
                        requestedCurriculumId;

                    if (effectiveCurriculumId) {
                        selectedCurriculum =
                            compatibleCurricula.find(
                                item =>
                                    Number(item.curriculum_id) ===
                                    effectiveCurriculumId
                            );

                    } else if (
                        compatibleCurricula.length === 1
                    ) {
                        selectedCurriculum =
                            compatibleCurricula[0];

                    } else {
                        fail(
                            409,
                            'Multiple curricula match the prepared subjects. Select the correct curriculum before confirmation.',
                            {
                                code: 'CURRICULUM_SELECTION_REQUIRED',
                                curricula: compatibleCurricula
                            }
                        );
                    }

                    if (!selectedCurriculum) {
                        fail(
                            400,
                            'Selected curriculum is not compatible with the prepared subjects.'
                        );
                    }

                    const selectedCurriculumId =
                        Number(selectedCurriculum.curriculum_id);

                    // Update the existing student profile.

                    await connection.execute(
                        `UPDATE students
                         SET program_id = ?,
                             curriculum_id = ?,
                             status = 'active'

                         WHERE student_id = ?`,
                        [
                            programId,
                            selectedCurriculumId,
                            studentId
                        ]
                    );

                    // Confirm all prepared subjects.

                    const ids =
                        group.enrollment_ids;

                    const placeholders =
                        ids.map(() => '?').join(', ');

                    const [updated] =
                        await connection.execute(
                            `UPDATE enrollments
                             SET status = 'enrolled'

                             WHERE enrollment_id IN (
                                 ${placeholders}
                             )

                             AND student_id = ?
                             AND status = 'pending'`,
                            [...ids, studentId]
                        );

                    if (
                        updated.affectedRows !== ids.length
                    ) {
                        fail(
                            409,
                            'Some enrollment records changed during confirmation. Refresh and review the current enrollment status.',
                            {
                                code: 'CONFIRMATION_CONFLICT'
                            }
                        );
                    }

                    const [updatedStudents] =
                        await connection.execute(
                            `SELECT
                                student_id,
                                student_no,
                                program_id,
                                curriculum_id,
                                year_level,
                                student_type,
                                status

                             FROM students

                             WHERE student_id = ?`,
                            [studentId]
                        );

                    const [confirmedEnrollments] =
                        await connection.execute(
                            `SELECT
                                enrollment_id,
                                student_id,
                                offering_id,
                                status

                             FROM enrollments

                             WHERE enrollment_id IN (
                                 ${placeholders}
                             )`,
                            ids
                        );

                    const student = updatedStudents[0];

                    return {
                        message:
                            'Student enrollment confirmed successfully.',

                        confirmed_subjects:
                            confirmedEnrollments.length,

                        student_id: studentId,

                        student_no: student.student_no,

                        program_id: programId,

                        program_code: group.program_code,

                        curriculum_id: selectedCurriculumId,

                        curriculum_year:
                            selectedCurriculum.curriculum_year,

                        year_level: yearLevel,

                        student_type: studentType,

                        period_id: periodId,

                        school_year: group.school_year,

                        semester: group.semester,

                        section_id: sectionId,

                        section_code: group.section_code,

                        student_status: 'active',

                        enrollment_status: 'enrolled',

                        student,

                        enrollments: confirmedEnrollments
                    };
                }
            );

            return res.json(result);

        } catch (error) {
            return sendError(
                res,
                error,
                'Unable to confirm enrollment.'
            );
        }
    }
);

module.exports = router;