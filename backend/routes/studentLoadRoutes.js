const express = require('express');
const pool = require('../config/mysql');

const router = express.Router();

// ======================================================
// HELPER FUNCTIONS
// ======================================================

function id(value) {
    if (
        value === null ||
        value === undefined ||
        value === '' ||
        typeof value === 'boolean'
    ) {
        return null;
    }

    const n = Number(value);

    return Number.isSafeInteger(n) && n > 0
        ? n
        : null;
}

function norm(value) {
    return String(value ?? '').trim().toLowerCase();
}

function term(value) {
    const v = norm(value);

    if (
        ['1', '1st', 'first', 'first semester'].includes(v)
    ) {
        return 'first';
    }

    if (
        ['2', '2nd', 'second', 'second semester'].includes(v)
    ) {
        return 'second';
    }

    if (['summer', 'summer term'].includes(v)) {
        return 'summer';
    }

    return v;
}

function passed(value, maximum = 3) {
    if (
        value === null ||
        value === undefined ||
        String(value).trim() === ''
    ) {
        return false;
    }

    const n = Number(value);

    return (
        Number.isFinite(n) &&
        n >= 1 &&
        n <= maximum
    );
}

function failed(value) {
    return Number(value) === 5;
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
                'A conflicting enrollment or offering already exists. Refresh and retry.'
        });
    }

    if (
        error.code === 'ER_LOCK_DEADLOCK' ||
        error.code === 'ER_LOCK_WAIT_TIMEOUT'
    ) {
        return res.status(409).json({
            message:
                'Academic records are being updated. Refresh and try again.'
        });
    }

    console.error(
        fallback,
        error.code || error.name
    );

    return res.status(500).json({
        message: fallback
    });
}

function placeholders(values) {
    return values.map(() => '?').join(', ');
}

async function transaction(work) {
    const connection = await pool.getConnection();

    try {
        await connection.query(
            'SET TRANSACTION ISOLATION LEVEL READ COMMITTED'
        );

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

async function rows(
    db,
    table,
    columns,
    filters = {}
) {
    const conditions = [];
    const parameters = [];

    for (
        const [key, value]
        of Object.entries(filters)
    ) {
        if (value === null) {
            conditions.push(`${key} IS NULL`);
        } else {
            conditions.push(`${key} = ?`);
            parameters.push(value);
        }
    }

    const where = conditions.length
        ? `WHERE ${conditions.join(' AND ')}`
        : '';

    const [data] = await db.execute(
        `SELECT ${columns}
         FROM ${table}
         ${where}`,
        parameters
    );

    return data;
}

async function byIds(
    db,
    table,
    columns,
    column,
    values
) {
    const ids = [
        ...new Set(
            values.map(id).filter(Boolean)
        )
    ];

    if (!ids.length) {
        return [];
    }

    const result = [];

    for (let i = 0; i < ids.length; i += 100) {
        const batch = ids.slice(i, i + 100);

        const [data] = await db.execute(
            `SELECT ${columns}

             FROM ${table}

             WHERE ${column} IN (
                 ${placeholders(batch)}
             )`,
            batch
        );

        result.push(...data);
    }

    return result;
}

function assignedPrograms(req) {
    return Array.isArray(req.assignedProgramIds)
        ? req.assignedProgramIds.map(Number)
        : [];
}

function requestInput(req) {
    return req.method === 'GET'
        ? req.query || {}
        : req.body || {};
}

function activeEnrollment(status) {
    return ['pending', 'enrolled'].includes(
        norm(status)
    );
}

function philippinesDate() {
    const parts = new Intl.DateTimeFormat(
        'en-CA',
        {
            timeZone: 'Asia/Manila',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit'
        }
    ).formatToParts(new Date());

    const value = type =>
        parts.find(part => part.type === type)?.value;

    return (
        `${value('year')}-` +
        `${value('month')}-` +
        `${value('day')}`
    );
}

async function lockPreparation(
    db,
    studentId,
    sectionId,
    periodId
) {
    const [students] = await db.execute(
        `SELECT student_id
         FROM students
         WHERE student_id = ?
         FOR UPDATE`,
        [studentId]
    );

    if (!students.length) {
        fail(404, 'Student not found.');
    }

    const [sections] = await db.execute(
        `SELECT section_id
         FROM sections
         WHERE section_id = ?
         FOR UPDATE`,
        [sectionId]
    );

    if (!sections.length) {
        fail(404, 'Section not found.');
    }

    const [periods] = await db.execute(
        `SELECT period_id
         FROM academic_periods
         WHERE period_id = ?
         FOR UPDATE`,
        [periodId]
    );

    if (!periods.length) {
        fail(404, 'Academic period not found.');
    }
}

// ======================================================
// STUDENT ACADEMIC CONTEXT
// ======================================================

async function context(
    req,
    studentId,
    periodId,
    db = pool
) {
    const input = requestInput(req);

    const authorizedPrograms =
        assignedPrograms(req);

    const student = (
        await rows(
            db,
            'students',
            `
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
            `,
            { student_id: studentId }
        )
    )[0];

    if (!student) {
        fail(404, 'Student not found.');
    }

    const officialProgramId =
        id(student.program_id);

    const officialCurriculumId =
        id(student.curriculum_id);

    const requestedProgramId =
        id(input.program_id);

    const requestedCurriculumId =
        id(input.curriculum_id);

    const unassigned =
        officialProgramId === null;

    if (
        unassigned &&
        norm(student.status) !== 'pending'
    ) {
        fail(
            403,
            'Student is not awaiting initial enrollment.'
        );
    }

    const programId = unassigned
        ? requestedProgramId
        : officialProgramId;

    if (!programId) {
        fail(400, 'Select a program for the student.');
    }

    if (!authorizedPrograms.includes(programId)) {
        fail(
            403,
            'You are not authorized to manage this program.'
        );
    }

    if (
        requestedProgramId &&
        requestedProgramId !== programId
    ) {
        fail(
            400,
            'Selected program does not match the student.'
        );
    }

    const yearLevel = id(student.year_level);

    if (!yearLevel) {
        fail(
            400,
            'Student has no recorded year level. ' +
            'Contact the Administrator or Registrar.'
        );
    }

    const studentType = String(
        student.student_type || ''
    ).trim();

    if (!studentType) {
        fail(
            400,
            'Student has no recorded student type. ' +
            'Contact the Administrator or Registrar.'
        );
    }

    const program = (
        await rows(
            db,
            'programs',
            'program_id, program_code, status',
            { program_id: programId }
        )
    )[0];

    if (
        !program ||
        norm(program.status) !== 'active'
    ) {
        fail(400, 'Selected program is inactive.');
    }

    const period = (
        await rows(
            db,
            'academic_periods',
            `
                period_id,
                school_year,
                semester,
                status
            `,
            { period_id: periodId }
        )
    )[0];

    if (!period) {
        fail(404, 'Academic period not found.');
    }

    const studentEnrollments = await rows(
        db,
        'enrollments',
        'enrollment_id, offering_id, status',
        { student_id: studentId }
    );

    const currentEnrollments =
        studentEnrollments.filter(
            enrollment =>
                activeEnrollment(enrollment.status)
        );

    const currentOfferings = await byIds(
        db,
        'subject_offerings',
        'offering_id, subject_id, section_id, period_id',
        'offering_id',
        currentEnrollments.map(
            enrollment => enrollment.offering_id
        )
    );

    const periodOfferings =
        currentOfferings.filter(
            offering =>
                Number(offering.period_id) === periodId
        );

    const existingSections = await byIds(
        db,
        'sections',
        'section_id, program_id, year_level, period_id',
        'section_id',
        periodOfferings.map(
            offering => offering.section_id
        )
    );

    const existingProgramIds = [
        ...new Set(
            existingSections
                .map(section => id(section.program_id))
                .filter(Boolean)
        )
    ];

    if (existingProgramIds.length > 1) {
        fail(
            409,
            'Student has existing enrollments in multiple programs. ' +
            'Registrar review is required.'
        );
    }

    if (
        existingProgramIds.length === 1 &&
        existingProgramIds[0] !== programId
    ) {
        fail(
            409,
            'Student already has a prepared enrollment ' +
            'under another program for this academic period.'
        );
    }

    const availableCurricula = await rows(
        db,
        'curricula',
        `
            curriculum_id,
            program_id,
            curriculum_year,
            description,
            status
        `,
        { program_id: programId }
    );

    const activeCurricula =
        availableCurricula.filter(
            curriculum =>
                norm(curriculum.status) === 'active'
        );

    if (
        officialCurriculumId &&
        requestedCurriculumId &&
        officialCurriculumId !== requestedCurriculumId
    ) {
        fail(
            400,
            'Selected curriculum does not match ' +
            'the student’s official curriculum.'
        );
    }

    const curriculumId =
        officialCurriculumId ||
        requestedCurriculumId;

    let curriculum = null;

    if (curriculumId) {
        curriculum = activeCurricula.find(
            item =>
                Number(item.curriculum_id) === curriculumId
        );

    } else if (activeCurricula.length === 1) {
        curriculum = activeCurricula[0];

    } else if (activeCurricula.length > 1) {
        fail(
            400,
            'Multiple active curricula are available. ' +
            'Select the appropriate curriculum.'
        );
    }

    if (!curriculum) {
        fail(
            400,
            'No valid active curriculum is available ' +
            'for the selected program.'
        );
    }

    if (
        Number(curriculum.program_id) !== programId
    ) {
        fail(
            400,
            'Curriculum does not belong to the selected program.'
        );
    }

    if (periodOfferings.length > 0) {
        const curriculumSubjects = await rows(
            db,
            'curriculum_subjects',
            'subject_id',
            {
                curriculum_id:
                    curriculum.curriculum_id
            }
        );

        const curriculumSubjectIds = new Set(
            curriculumSubjects.map(
                item => Number(item.subject_id)
            )
        );

        const incompatibleSubjects =
            periodOfferings.filter(
                offering =>
                    !curriculumSubjectIds.has(
                        Number(offering.subject_id)
                    )
            );

        if (incompatibleSubjects.length > 0) {
            fail(
                409,
                'Existing prepared subjects do not match ' +
                'the selected curriculum. Registrar review is required.'
            );
        }
    }

    return {
        student: {
            ...student,

            year_level: yearLevel,

            student_type: studentType,

            program_id: programId,

            curriculum_id:
                curriculum.curriculum_id,

            official_program_id:
                officialProgramId,

            official_curriculum_id:
                officialCurriculumId,

            is_unassigned: unassigned
        },

        program,
        curriculum,
        period
    };
}

// ======================================================
// AVAILABLE CURRICULA
// ======================================================

router.get(
    '/student-loads/curricula',
    async (req, res) => {
        try {
            const programId =
                id(req.query.program_id);

            if (!programId) {
                fail(400, 'Program is required.');
            }

            if (
                !assignedPrograms(req).includes(programId)
            ) {
                fail(
                    403,
                    'You are not authorized to manage this program.'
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

                 WHERE program_id = ?
                   AND status = 'active'

                 ORDER BY curriculum_year DESC`,
                [programId]
            );

            return res.json({ curricula });

        } catch (error) {
            return sendError(
                res,
                error,
                'Unable to retrieve available curricula.'
            );
        }
    }
);

// ======================================================
// SECTION DATA AND CAPACITY
// ======================================================

async function sectionData(
    programId,
    periodId,
    db = pool
) {
    const sections = await rows(
        db,
        'sections',
        `
            section_id,
            section_code,
            program_id,
            year_level,
            period_id,
            capacity,
            status
        `,
        {
            program_id: programId,
            period_id: periodId
        }
    );

    const offerings = await rows(
        db,
        'subject_offerings',
        `
            offering_id,
            subject_id,
            section_id,
            period_id,
            status,
            max_slots
        `,
        { period_id: periodId }
    );

    const sectionIds = new Set(
        sections.map(
            section => Number(section.section_id)
        )
    );

    const relevantOfferings =
        offerings.filter(
            offering =>
                sectionIds.has(
                    Number(offering.section_id)
                )
        );

    const enrollments = await byIds(
        db,
        'enrollments',
        'student_id, offering_id, status',
        'offering_id',
        relevantOfferings.map(
            offering => offering.offering_id
        )
    );

    const offeringSection = new Map(
        relevantOfferings.map(
            offering => [
                Number(offering.offering_id),
                Number(offering.section_id)
            ]
        )
    );

    const memberSets = new Map(
        sections.map(
            section => [
                Number(section.section_id),
                new Set()
            ]
        )
    );

    for (const enrollment of enrollments) {

        if (!activeEnrollment(enrollment.status)) {
            continue;
        }

        const sectionId = offeringSection.get(
            Number(enrollment.offering_id)
        );

        if (memberSets.has(sectionId)) {
            memberSets.get(sectionId).add(
                Number(enrollment.student_id)
            );
        }
    }

    return {
        sections: sections.map(section => {

            const enrolledCount =
                memberSets.get(
                    Number(section.section_id)
                )?.size || 0;

            return {
                ...section,

                enrolled_count: enrolledCount,

                remaining_slots: Math.max(
                    0,

                    Number(section.capacity || 0) -
                    enrolledCount
                )
            };
        }),

        offerings: relevantOfferings,

        enrollments,

        memberSets
    };
}

// ======================================================
// BUILD STUDENT SUBJECT LOAD
// ======================================================

async function buildLoad(
    req,
    studentId,
    periodId,
    db = pool
) {
    const {
        student,
        program,
        curriculum,
        period
    } = await context(
        req,
        studentId,
        periodId,
        db
    );

    const [
        links,
        prerequisites,
        subjects,
        studentEnrollments,
        credits,
        sectionInfo
    ] = await Promise.all([

        rows(
            db,
            'curriculum_subjects',
            `
                subject_id,
                year_level,
                semester,
                is_required
            `,
            {
                curriculum_id:
                    curriculum.curriculum_id
            }
        ),

        rows(
            db,
            'subject_prerequisites',
            `
                subject_id,
                prerequisite_subject_id,
                minimum_grade,
                status
            `
        ),

        rows(
            db,
            'subjects',
            `
                subject_id,
                subject_code,
                subject_title,
                units,
                status
            `
        ),

        rows(
            db,
            'enrollments',
            `
                enrollment_id,
                student_id,
                offering_id,
                status
            `,
            { student_id: studentId }
        ),

        rows(
            db,
            'student_credited_subjects',
            `
                subject_id,
                grade_value,
                status,
                validated_at
            `,
            { student_id: studentId }
        ),

        sectionData(
            student.program_id,
            periodId,
            db
        )
    ]);

    const subjectMap = new Map(
        subjects.map(subject => [
            Number(subject.subject_id),
            subject
        ])
    );

    const historicalOfferings = await byIds(
        db,
        'subject_offerings',
        `
            offering_id,
            subject_id,
            section_id,
            period_id
        `,
        'offering_id',
        studentEnrollments.map(
            enrollment => enrollment.offering_id
        )
    );

    const historicalMap = new Map(
        historicalOfferings.map(offering => [
            Number(offering.offering_id),
            offering
        ])
    );

    const grades = await byIds(
        db,
        'grades',
        'enrollment_id, grade, status',
        'enrollment_id',
        studentEnrollments.map(
            enrollment => enrollment.enrollment_id
        )
    );

    const gradesMap = new Map();

    for (const grade of grades) {

        const key = Number(grade.enrollment_id);

        if (!gradesMap.has(key)) {
            gradesMap.set(key, []);
        }

        gradesMap.get(key).push(grade);
    }

    const completed = new Map();
    const failures = new Set();
    const alreadyEnrolled = new Set();
    const currentSectionIds = new Set();
    const prepared = [];

    for (const enrollment of studentEnrollments) {

        const offering = historicalMap.get(
            Number(enrollment.offering_id)
        );

        if (!offering) continue;

        const subjectId =
            Number(offering.subject_id);

        const enrollmentStatus =
            norm(enrollment.status);

        const enrollmentGrades =
            gradesMap.get(
                Number(enrollment.enrollment_id)
            ) || [];

        const finalGrades =
            enrollmentGrades.filter(
                grade =>
                    [
                        'finalized',
                        'posted',
                        'approved'
                    ].includes(norm(grade.status))
            );

        const isCurrentPeriod =
            Number(offering.period_id) === periodId;

        if (
            isCurrentPeriod &&
            activeEnrollment(enrollmentStatus)
        ) {
            alreadyEnrolled.add(subjectId);

            currentSectionIds.add(
                Number(offering.section_id)
            );

            const subject =
                subjectMap.get(subjectId);

            const section =
                sectionInfo.sections.find(
                    item =>
                        Number(item.section_id) ===
                        Number(offering.section_id)
                );

            prepared.push({
                enrollment_id:
                    enrollment.enrollment_id,

                subject_id: subjectId,

                subject_code:
                    subject?.subject_code || '',

                subject_title:
                    subject?.subject_title || '',

                units:
                    subject?.units || 0,

                section_id:
                    offering.section_id,

                section_code:
                    section?.section_code || '',

                status:
                    enrollment.status
            });
        }

        if (
            enrollmentStatus === 'enrolled' &&
            finalGrades.length === 0
        ) {
            alreadyEnrolled.add(subjectId);
        }

        if (enrollmentStatus !== 'enrolled') {
            continue;
        }

        for (const grade of finalGrades) {

            if (passed(grade.grade)) {
                const previous =
                    completed.get(subjectId);

                const value = Number(grade.grade);

                if (
                    previous === undefined ||
                    value < previous
                ) {
                    completed.set(subjectId, value);
                }
            }

            if (failed(grade.grade)) {
                failures.add(subjectId);
            }
        }
    }

    // Include approved or validated credited subjects.

    for (const credit of credits) {

        if (
            !['approved', 'validated'].includes(
                norm(credit.status)
            ) ||

            !credit.validated_at ||

            !passed(credit.grade_value)
        ) {
            continue;
        }

        const subjectId =
            Number(credit.subject_id);

        const grade =
            Number(credit.grade_value);

        const previous =
            completed.get(subjectId);

        if (
            previous === undefined ||
            grade < previous
        ) {
            completed.set(subjectId, grade);
        }
    }

    const uniqueLinks = new Map();

    for (const link of links) {
        uniqueLinks.set(
            Number(link.subject_id),
            link
        );
    }

    const loadSubjects =
        [...uniqueLinks.values()]
            .map(link => {

                const subjectId =
                    Number(link.subject_id);

                const subject =
                    subjectMap.get(subjectId);

                if (!subject) return null;

                const required =
                    prerequisites.filter(
                        prerequisite =>
                            Number(prerequisite.subject_id) ===
                                subjectId &&

                            !['inactive', 'disabled'].includes(
                                norm(prerequisite.status)
                            )
                    );

                const missing = required
                    .filter(prerequisite => {

                        const minimum =
                            prerequisite.minimum_grade == null ||

                            String(
                                prerequisite.minimum_grade
                            ).trim() === ''

                                ? 3

                                : Number(
                                    prerequisite.minimum_grade
                                );

                        const actual = completed.get(
                            Number(
                                prerequisite.prerequisite_subject_id
                            )
                        );

                        return (
                            actual === undefined ||

                            !Number.isFinite(minimum) ||

                            actual > minimum
                        );
                    })
                    .map(prerequisite =>
                        subjectMap.get(
                            Number(
                                prerequisite.prerequisite_subject_id
                            )
                        )?.subject_code ||

                        `Subject #${prerequisite.prerequisite_subject_id}`
                    );

                const alreadyPassed =
                    completed.has(subjectId);

                const enrolled =
                    alreadyEnrolled.has(subjectId);

                const inactive =
                    ['inactive', 'disabled'].includes(
                        norm(subject.status)
                    );

                let reason = '';

                if (inactive) {
                    reason = 'Subject is inactive.';

                } else if (alreadyPassed) {
                    reason = 'Already passed or credited.';

                } else if (enrolled) {
                    reason = 'Already pending or enrolled.';

                } else if (missing.length) {
                    reason =
                        `Unmet prerequisites: ${missing.join(', ')}`;
                }

                const eligible =
                    !inactive &&
                    !alreadyPassed &&
                    !enrolled &&
                    !missing.length;

                return {
                    ...subject,

                    curriculum_year_level:
                        link.year_level,

                    curriculum_semester:
                        link.semester,

                    previously_failed:
                        failures.has(subjectId) &&
                        !alreadyPassed,

                    already_passed: alreadyPassed,

                    already_enrolled: enrolled,

                    unmet_prerequisites: missing,

                    academically_eligible: eligible,

                    eligible,

                    reason
                };
            })

            .filter(Boolean)

            .sort(
                (a, b) =>
                    Number(a.curriculum_year_level) -
                        Number(b.curriculum_year_level) ||

                    String(a.subject_code).localeCompare(
                        String(b.subject_code)
                    )
            );

    const existingSectionIds =
        [...currentSectionIds];

    const curriculumYearLevels = [
        ...new Set(
            links
                .map(link => id(link.year_level))
                .filter(Boolean)
        )
    ].sort((a, b) => a - b);

    return {
        student,

        program,

        curriculum,

        period,

        curriculum_year_levels:
            curriculumYearLevels,

        subjects: loadSubjects,

        sections: sectionInfo.sections.filter(
            section =>
                Number(section.year_level) ===
                    Number(student.year_level) &&

                norm(section.status) === 'active'
        ),

        prepared,

        existing_section_id:
            existingSectionIds.length === 1
                ? existingSectionIds[0]
                : null,

        conflicting_sections:
            existingSectionIds.length > 1
    };
}

// ======================================================
// GET STUDENT SUBJECT LOAD
// ======================================================

router.get('/student-loads', async (req, res) => {
    try {
        const studentId =
            id(req.query.student_id);

        const periodId =
            id(req.query.period_id);

        if (!studentId || !periodId) {
            fail(
                400,
                'Student and academic period are required.'
            );
        }

        const load = await buildLoad(
            req,
            studentId,
            periodId
        );

        return res.json(load);

    } catch (error) {
        return sendError(
            res,
            error,
            'Unable to load student subjects.'
        );
    }
});

// ======================================================
// SHARED OFFERING AND SECTION VALIDATION
// ======================================================

function validateSection(load, sectionId) {
    if (norm(load.period.status) !== 'active') {
        fail(
            400,
            'Academic period is inactive.'
        );
    }

    if (load.conflicting_sections) {
        fail(
            409,
            'Student has existing loads in multiple sections. ' +
            'Registrar review is required.'
        );
    }

    if (
        load.existing_section_id &&
        Number(load.existing_section_id) !== sectionId
    ) {
        fail(
            409,
            'Student already has a different section ' +
            'for this academic period.'
        );
    }

    const section = load.sections.find(
        item =>
            Number(item.section_id) === sectionId
    );

    if (!section) {
        fail(
            400,
            'Section must match the student’s program, ' +
            'year level and academic period.'
        );
    }

    return section;
}

function validateSubjectIds(values) {
    if (
        !Array.isArray(values) ||
        !values.length ||
        values.length > 100
    ) {
        fail(
            400,
            'Select at least one valid subject.'
        );
    }

    const ids = values.map(id);

    if (
        ids.some(value => !value) ||
        new Set(ids).size !== ids.length
    ) {
        fail(
            400,
            'Invalid or duplicate subject selection.'
        );
    }

    return ids;
}

async function createOffering(
    db,
    subjectId,
    section,
    periodId
) {
    const capacity = Number(section.capacity);

    const [insert] = await db.execute(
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
            section.section_id,
            periodId,

            capacity > 0
                ? capacity
                : null
        ]
    );

    return {
        offering_id: insert.insertId,

        subject_id: subjectId,

        max_slots:
            capacity > 0
                ? capacity
                : null,

        status: 'active'
    };
}

async function verifyCurrentProgramAccess(
    db,
    req,
    programId
) {
    const [assignments] = await db.execute(
        `SELECT program_id

         FROM user_program_assignments

         WHERE user_id = ?
           AND program_id = ?
           AND status = 'active'

         FOR UPDATE`,
        [
            req.user.user_id,
            programId
        ]
    );

    if (!assignments.length) {
        fail(
            403,
            'You are not authorized to manage this program.'
        );
    }
}

// ======================================================
// SETUP SUBJECT OFFERINGS
// ======================================================

router.post(
    '/student-loads/setup-offerings',
    async (req, res) => {
        try {
            const studentId =
                id(req.body?.student_id);

            const periodId =
                id(req.body?.period_id);

            const sectionId =
                id(req.body?.section_id);

            if (!studentId || !periodId || !sectionId) {
                fail(
                    400,
                    'Student, period and section are required.'
                );
            }

            const subjectIds = validateSubjectIds(
                req.body?.subject_ids
            );

            const result = await transaction(
                async connection => {

                    await lockPreparation(
                        connection,
                        studentId,
                        sectionId,
                        periodId
                    );

                    const load = await buildLoad(
                        req,
                        studentId,
                        periodId,
                        connection
                    );

                    await verifyCurrentProgramAccess(
                        connection,
                        req,
                        load.student.program_id
                    );

                    const section = validateSection(
                        load,
                        sectionId
                    );

                    for (const subjectId of subjectIds) {

                        const subject =
                            load.subjects.find(
                                item =>
                                    Number(item.subject_id) ===
                                    subjectId
                            );

                        if (
                            !subject ||

                            Number(
                                subject.curriculum_year_level
                            ) !== Number(load.student.year_level) ||

                            term(subject.curriculum_semester) !==
                                term(load.period.semester)
                        ) {
                            fail(
                                400,
                                'Subject is not in this year and semester.'
                            );
                        }
                    }

                    const existing = await rows(
                        connection,
                        'subject_offerings',
                        'subject_id',
                        {
                            section_id: sectionId,
                            period_id: periodId
                        }
                    );

                    const existingIds = new Set(
                        existing.map(
                            item => Number(item.subject_id)
                        )
                    );

                    const missing =
                        subjectIds.filter(
                            subjectId =>
                                !existingIds.has(subjectId)
                        );

                    for (const subjectId of missing) {
                        await createOffering(
                            connection,
                            subjectId,
                            section,
                            periodId
                        );
                    }

                    return {
                        message:
                            `${missing.length} missing offering(s) created.`,

                        created_count:
                            missing.length
                    };
                }
            );

            return res.json(result);

        } catch (error) {
            return sendError(
                res,
                error,
                'Unable to set up offerings.'
            );
        }
    }
);

// ======================================================
// PREPARE STUDENT ENROLLMENT
// ======================================================

router.post('/student-loads', async (req, res) => {
    try {
        const studentId =
            id(req.body?.student_id);

        const periodId =
            id(req.body?.period_id);

        let sectionId =
            id(req.body?.section_id);

        const offeringId =
            id(req.body?.offering_id);

        if (!studentId || !periodId) {
            fail(
                400,
                'Student and academic period are required.'
            );
        }

        const result = await transaction(
            async connection => {

                let subjectIds;

                // Support legacy offering_id requests.

                if (offeringId) {
                    const offering = (
                        await rows(
                            connection,
                            'subject_offerings',
                            `
                                offering_id,
                                subject_id,
                                section_id,
                                period_id
                            `,
                            {
                                offering_id: offeringId
                            }
                        )
                    )[0];

                    if (
                        !offering ||

                        Number(offering.period_id) !==
                            periodId
                    ) {
                        fail(400, 'Invalid offering.');
                    }

                    sectionId =
                        Number(offering.section_id);

                    subjectIds = [
                        Number(offering.subject_id)
                    ];

                } else {
                    subjectIds = validateSubjectIds(
                        req.body?.subject_ids
                    );
                }

                if (!sectionId) {
                    fail(
                        400,
                        'Choose a valid section.'
                    );
                }

                // Lock shared records before validation.

                await lockPreparation(
                    connection,
                    studentId,
                    sectionId,
                    periodId
                );

                const load = await buildLoad(
                    req,
                    studentId,
                    periodId,
                    connection
                );

                await verifyCurrentProgramAccess(
                    connection,
                    req,
                    load.student.program_id
                );

                if (
                    !['pending', 'active'].includes(
                        norm(load.student.status)
                    )
                ) {
                    fail(
                        409,
                        'Student status does not permit enrollment.'
                    );
                }

                const section = validateSection(
                    load,
                    sectionId
                );

                const selected =
                    subjectIds.map(
                        subjectId =>
                            load.subjects.find(
                                subject =>
                                    Number(subject.subject_id) ===
                                    subjectId
                            )
                    );

                // Validate academic eligibility.

                for (const subject of selected) {

                    if (
                        !subject ||
                        !subject.academically_eligible
                    ) {
                        fail(
                            409,

                            `${subject?.subject_code || 'Subject'} ` +
                            'is not eligible.'
                        );
                    }

                    const regular =
                        Number(subject.curriculum_year_level) ===
                            Number(load.student.year_level) &&

                        term(subject.curriculum_semester) ===
                            term(load.period.semester);

                    if (
                        !regular &&
                        !subject.previously_failed
                    ) {
                        fail(
                            400,

                            `${subject.subject_code} is not a regular ` +
                            'subject or eligible retake.'
                        );
                    }
                }

                // Validate section capacity.

                const sectionInfo = await sectionData(
                    load.student.program_id,
                    periodId,
                    connection
                );

                const members =
                    sectionInfo.memberSets.get(sectionId) ||
                    new Set();

                const capacity =
                    Number(section.capacity || 0);

                if (
                    !Number.isFinite(capacity) ||
                    capacity <= 0
                ) {
                    fail(
                        400,
                        'Selected section has an invalid capacity.'
                    );
                }

                if (
                    !members.has(studentId) &&
                    members.size >= capacity
                ) {
                    fail(
                        409,

                        `${section.section_code} is full ` +
                        `(${members.size}/${capacity}).`
                    );
                }

                // Retrieve and lock existing offerings.

                const [existing] =
                    await connection.execute(
                        `SELECT
                            offering_id,
                            subject_id,
                            section_id,
                            period_id,
                            status,
                            max_slots

                         FROM subject_offerings

                         WHERE section_id = ?
                           AND period_id = ?

                         FOR UPDATE`,
                        [
                            sectionId,
                            periodId
                        ]
                    );

                const chosen = new Map();

                for (const subjectId of subjectIds) {

                    const active = existing.find(
                        offering =>
                            Number(offering.subject_id) ===
                                subjectId &&

                            norm(offering.status) === 'active'
                    );

                    if (active) {
                        chosen.set(subjectId, active);
                        continue;
                    }

                    const inactive = existing.find(
                        offering =>
                            Number(offering.subject_id) ===
                            subjectId
                    );

                    if (inactive) {
                        fail(
                            409,

                            `Offering for subject #${subjectId} ` +
                            'is inactive. Ask the Registrar to review it.'
                        );
                    }

                    const created = await createOffering(
                        connection,
                        subjectId,
                        section,
                        periodId
                    );

                    chosen.set(
                        subjectId,
                        created
                    );
                }

                // Verify individual offering capacity.

                const offeringIds = [
                    ...chosen.values()
                ].map(
                    offering =>
                        Number(offering.offering_id)
                );

                const occupied = await byIds(
                    connection,
                    'enrollments',
                    'student_id, offering_id, status',
                    'offering_id',
                    offeringIds
                );

                for (const subject of selected) {

                    const offering = chosen.get(
                        Number(subject.subject_id)
                    );

                    const activeEnrollments =
                        occupied.filter(
                            enrollment =>
                                Number(enrollment.offering_id) ===
                                    Number(offering.offering_id) &&

                                activeEnrollment(enrollment.status)
                        );

                    const duplicate =
                        activeEnrollments.some(
                            enrollment =>
                                Number(enrollment.student_id) ===
                                studentId
                        );

                    if (duplicate) {
                        fail(
                            409,

                            `${subject.subject_code} is already ` +
                            'pending or enrolled.'
                        );
                    }

                    const limit = Number(
                        offering.max_slots || capacity
                    );

                    if (
                        limit > 0 &&
                        activeEnrollments.length >= limit
                    ) {
                        fail(
                            409,

                            `${subject.subject_code} has reached ` +
                            'its offering capacity.'
                        );
                    }
                }

                const enrollmentDate =
                    philippinesDate();

                const insertedIds = [];

                // Prepare pending enrollments.

                for (const subjectId of subjectIds) {

                    const [insert] =
                        await connection.execute(
                            `INSERT INTO enrollments (
                                student_id,
                                offering_id,
                                enrollment_date,
                                status
                             )

                             VALUES (
                                ?, ?, ?, 'pending'
                             )`,
                            [
                                studentId,

                                chosen.get(
                                    subjectId
                                ).offering_id,

                                enrollmentDate
                            ]
                        );

                    insertedIds.push(
                        insert.insertId
                    );
                }

                const [enrollments] =
                    await connection.execute(
                        `SELECT
                            enrollment_id,
                            student_id,
                            offering_id,
                            status

                         FROM enrollments

                         WHERE enrollment_id IN (
                             ${placeholders(insertedIds)}
                         )

                         ORDER BY enrollment_id ASC`,
                        insertedIds
                    );

                // Official academic assignment remains
                // under the Registrar's authority.

                return {
                    message:
                        `${enrollments.length} subject(s) prepared for ` +
                        `${section.section_code}. ` +
                        'Pending Registrar confirmation.',

                    enrollments,

                    section_code:
                        section.section_code,

                    student_id:
                        studentId,

                    program_id:
                        load.student.program_id,

                    curriculum_id:
                        load.student.curriculum_id,

                    year_level:
                        load.student.year_level,

                    student_type:
                        load.student.student_type,

                    period_id:
                        periodId,

                    school_year:
                        load.period.school_year,

                    semester:
                        load.period.semester,

                    requires_registrar_confirmation: true
                };
            }
        );

        return res.status(201).json(result);

    } catch (error) {
        return sendError(
            res,
            error,
            'Unable to prepare enrollment.'
        );
    }
});

// ======================================================
// EXPORT ROUTER
// ======================================================

module.exports = router;