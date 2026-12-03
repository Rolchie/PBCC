const express = require('express');
const crypto = require('crypto');

const pool = require('../config/mysql');
const authenticateUser = require('../middleware/authMiddleware');
const requireRole = require('../middleware/roleMiddleware');
const { hashPassword } = require('../utils/auth');

const router = express.Router();

const VALID_ROLES = [
    'Student',
    'Faculty',
    'Registrar Personnel',
    'Program Office Personnel',
    'Administrator'
];

const VALID_STATUSES = ['active', 'inactive'];

const VALID_YEAR_LEVELS = [1, 2, 3, 4];

const VALID_STUDENT_TYPES = [
    'Incoming',
    'Continuing',
    'Returning',
    'Transferee',
    'Shiftee'
];

const USER_COLUMNS = `
    user_id,
    auth_user_id,
    username,
    first_name,
    middle_name,
    last_name,
    role,
    status,
    must_change_password
`;

router.use(
    authenticateUser,
    requireRole('Administrator')
);

// ========================================
// HELPER FUNCTIONS
// ========================================

function normalizeStatus(status) {
    return typeof status === 'string'
        ? status.trim().toLowerCase()
        : '';
}

function cleanText(value) {
    return typeof value === 'string'
        ? value.trim()
        : '';
}

function publicUser(user) {
    return {
        ...user,
        must_change_password:
            Number(user.must_change_password) === 1
    };
}

function fail(status, message) {
    const error = new Error(message);
    error.httpStatus = status;
    throw error;
}

function handleError(res, error, fallback) {
    if (error.httpStatus) {
        return res.status(error.httpStatus).json({
            message: error.message
        });
    }

    if (error.code === 'ER_DUP_ENTRY') {
        return res.status(409).json({
            message: 'A conflicting account or record already exists.'
        });
    }

    console.error(
        'Administrator operation failed:',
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

async function writeAuditLog(
    connection,
    actorId,
    action,
    recordId
) {
    await connection.execute(
        `INSERT INTO audit_logs (
            user_id,
            action,
            table_name,
            record_id,
            timestamp
        )
        VALUES (?, ?, 'users', ?, UTC_TIMESTAMP(6))`,
        [actorId, action, recordId]
    );
}

// ========================================
// GET ALL USER ACCOUNTS
// GET /api/admin/users
// ========================================

router.get('/', async (req, res) => {
    try {
        const [users] = await pool.execute(
            `SELECT ${USER_COLUMNS}
             FROM users
             ORDER BY user_id DESC`
        );

        return res.status(200).json({
            message: 'User accounts retrieved successfully.',
            users: users.map(publicUser)
        });

    } catch (error) {
        return handleError(
            res,
            error,
            'Failed to retrieve user accounts.'
        );
    }
});

// ========================================
// CREATE USER ACCOUNT
// POST /api/admin/users
// ========================================

router.post('/', async (req, res) => {
    try {
        const {
            first_name,
            middle_name,
            last_name,
            email,
            role,
            year_level,
            student_type
        } = req.body || {};

        const cleanFirstName = cleanText(first_name);
        const cleanMiddleName = cleanText(middle_name);
        const cleanLastName = cleanText(last_name);
        const cleanEmail = cleanText(email).toLowerCase();

        if (!cleanFirstName || !cleanLastName) {
            fail(
                400,
                'First name and last name are required.'
            );
        }

        if (
            cleanFirstName.length > 100 ||
            cleanMiddleName.length > 100 ||
            cleanLastName.length > 100
        ) {
            fail(
                400,
                'Each name field must contain no more than 100 characters.'
            );
        }

        if (
            !cleanEmail ||
            cleanEmail.length > 100 ||
            !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)
        ) {
            fail(
                400,
                'Please enter a valid email address.'
            );
        }

        if (!VALID_ROLES.includes(role)) {
            fail(400, 'Invalid PBCC user role.');
        }

        let cleanYearLevel = null;
        let cleanStudentType = null;

        // Validate student-specific information.

        if (role === 'Student') {
            cleanYearLevel = Number(year_level);
            cleanStudentType = cleanText(student_type);

            if (!VALID_YEAR_LEVELS.includes(cleanYearLevel)) {
                fail(
                    400,
                    'Please select a valid year level.'
                );
            }

            if (!VALID_STUDENT_TYPES.includes(cleanStudentType)) {
                fail(
                    400,
                    'Please select a valid student type.'
                );
            }
        }

        // Generate a unique temporary password.

        const temporaryPassword = crypto
            .randomBytes(24)
            .toString('base64url');

        const passwordHash = await hashPassword(
            temporaryPassword
        );

        const result = await transaction(
            async connection => {

                // Check for duplicate email.

                const [existingUsers] =
                    await connection.execute(
                        `SELECT user_id
                         FROM users
                         WHERE LOWER(username) = LOWER(?)
                         LIMIT 1`,
                        [cleanEmail]
                    );

                if (existingUsers.length > 0) {
                    fail(
                        409,
                        'An account with this email already exists.'
                    );
                }

                // Create the application user.

                const [insert] = await connection.execute(
                    `INSERT INTO users (
                        username,
                        password_hash,
                        first_name,
                        middle_name,
                        last_name,
                        role,
                        status,
                        must_change_password,
                        created_at,
                        updated_at
                    )
                    VALUES (
                        ?, ?, ?, ?, ?, ?,
                        'active',
                        TRUE,
                        UTC_TIMESTAMP(6),
                        UTC_TIMESTAMP(6)
                    )`,
                    [
                        cleanEmail,
                        passwordHash,
                        cleanFirstName,
                        cleanMiddleName || null,
                        cleanLastName,
                        role
                    ]
                );

                const userId = insert.insertId;

                let student = null;

                // The existing MySQL trigger creates
                // the student profile automatically.

                if (role === 'Student') {

                    const [profiles] =
                        await connection.execute(
                            `SELECT student_id
                             FROM students
                             WHERE user_id = ?
                             FOR UPDATE`,
                            [userId]
                        );

                    if (profiles.length !== 1) {
                        fail(
                            500,
                            'Automatic student profile creation failed.'
                        );
                    }

                    await connection.execute(
                        `UPDATE students
                         SET year_level = ?,
                             student_type = ?
                         WHERE user_id = ?`,
                        [
                            cleanYearLevel,
                            cleanStudentType,
                            userId
                        ]
                    );

                    const [studentRows] =
                        await connection.execute(
                            `SELECT *
                             FROM students
                             WHERE user_id = ?`,
                            [userId]
                        );

                    student = studentRows[0];
                }

                // Retrieve the newly created account.

                const [users] = await connection.execute(
                    `SELECT ${USER_COLUMNS}
                     FROM users
                     WHERE user_id = ?`,
                    [userId]
                );

                // Record account creation in the audit log.

                await writeAuditLog(
                    connection,
                    req.user.user_id,
                    'CREATE_USER',
                    userId
                );

                return {
                    user: publicUser(users[0]),
                    student
                };
            }
        );

        res.set('Cache-Control', 'no-store');

        return res.status(201).json({
            message: role === 'Student'
                ? 'Student account and profile created successfully.'
                : 'User account created successfully.',
            user: result.user,
            student: result.student,
            temporary_password: temporaryPassword,
            auditLogged: true
        });

    } catch (error) {
        return handleError(
            res,
            error,
            'Failed to create user account.'
        );
    }
});

// ========================================
// UPDATE USER ACCOUNT
// PATCH /api/admin/users/:userId
// ========================================

router.patch('/:userId', async (req, res) => {
    try {
        const userId = Number(req.params.userId);

        if (
            !Number.isSafeInteger(userId) ||
            userId <= 0
        ) {
            fail(400, 'Invalid user ID.');
        }

        const body = req.body || {};

        const allowedFields = ['role', 'status'];

        if (
            Object.keys(body).some(
                key => !allowedFields.includes(key)
            )
        ) {
            fail(
                400,
                'Only user role and account status can be edited.'
            );
        }

        const updates = {};

        if (body.role !== undefined) {

            if (!VALID_ROLES.includes(body.role)) {
                fail(400, 'Invalid PBCC user role.');
            }

            updates.role = body.role;
        }

        if (body.status !== undefined) {

            const cleanStatus = normalizeStatus(
                body.status
            );

            if (!VALID_STATUSES.includes(cleanStatus)) {
                fail(400, 'Invalid account status.');
            }

            updates.status = cleanStatus;
        }

        if (Object.keys(updates).length === 0) {
            fail(
                400,
                'No valid account changes were provided.'
            );
        }

        const result = await transaction(
            async connection => {

                const [users] = await connection.execute(
                    `SELECT ${USER_COLUMNS}
                     FROM users
                     WHERE user_id = ?
                     FOR UPDATE`,
                    [userId]
                );

                if (users.length !== 1) {
                    fail(404, 'User account not found.');
                }

                const targetUser = users[0];

                // Protect the administrator's own account.

                if (Number(req.user.user_id) === userId) {
                    if (
                        (
                            updates.role &&
                            updates.role !== 'Administrator'
                        ) ||
                        (
                            updates.status &&
                            updates.status !== 'active'
                        )
                    ) {
                        fail(
                            403,
                            'You cannot deactivate or remove your own Administrator access.'
                        );
                    }
                }

                const roleChanged =
                    updates.role !== undefined &&
                    updates.role !== targetUser.role;

                const statusChanged =
                    updates.status !== undefined &&
                    updates.status !==
                        normalizeStatus(targetUser.status);

                // Student accounts require academic details.

                if (
                    roleChanged &&
                    updates.role === 'Student'
                ) {
                    fail(
                        400,
                        'Changing an existing account to Student requires a separate academic profile setup.'
                    );
                }

                if (!roleChanged && !statusChanged) {
                    return {
                        message: 'No account changes were necessary.',
                        user: publicUser(targetUser),
                        auditLogged: true
                    };
                }

                const fields = [];
                const values = [];

                if (roleChanged) {
                    fields.push('role = ?');
                    values.push(updates.role);
                }

                if (statusChanged) {
                    fields.push('status = ?');
                    values.push(updates.status);
                }

                fields.push(
                    'updated_at = UTC_TIMESTAMP(6)'
                );

                values.push(userId);

                await connection.execute(
                    `UPDATE users
                     SET ${fields.join(', ')}
                     WHERE user_id = ?`,
                    values
                );

                // Revoke existing sessions following
                // account role or status changes.

                await connection.execute(
                    `UPDATE auth_sessions
                     SET revoked_at = UTC_TIMESTAMP(6)
                     WHERE user_id = ?
                       AND revoked_at IS NULL`,
                    [userId]
                );

                if (roleChanged) {
                    await writeAuditLog(
                        connection,
                        req.user.user_id,
                        'UPDATE_USER_ROLE',
                        userId
                    );
                }

                if (statusChanged) {
                    await writeAuditLog(
                        connection,
                        req.user.user_id,
                        'UPDATE_USER_STATUS',
                        userId
                    );
                }

                const [updatedUsers] =
                    await connection.execute(
                        `SELECT ${USER_COLUMNS}
                         FROM users
                         WHERE user_id = ?`,
                        [userId]
                    );

                return {
                    message: 'User account updated successfully.',
                    user: publicUser(updatedUsers[0]),
                    auditLogged: true
                };
            }
        );

        return res.status(200).json(result);

    } catch (error) {
        return handleError(
            res,
            error,
            'Failed to update user account.'
        );
    }
});

module.exports = router;