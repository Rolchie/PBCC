const express = require('express');
const pool = require('../config/mysql');
const authenticateUser = require('../middleware/authMiddleware');
const requireRole = require('../middleware/roleMiddleware');

const {
    hashPassword,
    verifyPassword,
    generateAccessToken,
    verifyAccessToken,
    generateRefreshToken,
    hashRefreshToken
} = require('../utils/auth');

const router = express.Router();

const VALID_ROLES = new Set([
    'Student',
    'Faculty',
    'Registrar Personnel',
    'Program Office Personnel',
    'Administrator'
]);

// ========================================
// AUTHENTICATION CONFIGURATION
// ========================================

const refreshSetting =
    process.env.JWT_REFRESH_EXPIRES_IN || '7d';

const match = /^(\d+)d$/.exec(refreshSetting);

const refreshDays = match ? Number(match[1]) : 0;

if (
    !Number.isSafeInteger(refreshDays) ||
    refreshDays < 1 ||
    refreshDays > 30
) {
    throw new Error(
        'JWT_REFRESH_EXPIRES_IN must be between 1d and 30d'
    );
}

const refreshSeconds = refreshDays * 86400;

const USER_COLUMNS =
    'user_id, username, role, status, must_change_password';

// ========================================
// HELPER FUNCTIONS
// ========================================

const active = user =>
    user?.status?.trim().toLowerCase() === 'active' &&
    VALID_ROLES.has(user.role);

const publicUser = user => ({
    user_id: user.user_id,
    username: user.username,
    role: user.role,
    status: user.status,
    must_change_password:
        Number(user.must_change_password) === 1
});

function fail(status, message) {
    const error = new Error(message);
    error.httpStatus = status;
    throw error;
}

function handleError(res, error) {
    if (error.httpStatus) {
        return res.status(error.httpStatus).json({
            message: error.message
        });
    }

    console.error(
        'Authentication operation failed:',
        error.code || error.name
    );

    return res.status(500).json({
        message: 'Authentication failed. Please try again.'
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

function sessionPayload(user, sessionId, refreshToken) {
    const accessToken = generateAccessToken(
        user,
        sessionId
    );

    const { exp } = verifyAccessToken(accessToken);

    return {
        access_token: accessToken,
        refresh_token: refreshToken,
        token_type: 'bearer',
        expires_at: exp,
        expires_in: Math.max(
            0,
            exp - Math.floor(Date.now() / 1000)
        )
    };
}

// ========================================
// AUTHENTICATION TEST ROUTE
// GET /api/auth/test
// ========================================

router.get('/test', (req, res) => {
    return res.json({
        message: 'Authentication route is working.'
    });
});

// ========================================
// USER LOGIN
// POST /api/auth/login
// ========================================

router.post('/login', async (req, res) => {
    try {
        const { email, password } = req.body || {};

        if (
            typeof email !== 'string' ||
            !email.trim() ||
            email.trim().length > 100 ||
            typeof password !== 'string' ||
            !password ||
            Buffer.byteLength(password, 'utf8') > 72
        ) {
            fail(400, 'Valid email and password are required.');
        }

        const [rows] = await pool.execute(
            `SELECT ${USER_COLUMNS}, password_hash
             FROM users
             WHERE LOWER(username) = LOWER(?)
             LIMIT 2`,
            [email.trim()]
        );

        const candidate =
            rows.length === 1 ? rows[0] : null;

        if (
            !candidate ||
            !(await verifyPassword(
                password,
                candidate.password_hash
            ))
        ) {
            fail(401, 'Invalid email or password.');
        }

        const result = await transaction(
            async connection => {
                const [locked] = await connection.execute(
                    `SELECT ${USER_COLUMNS}, password_hash
                     FROM users
                     WHERE user_id = ?
                     FOR UPDATE`,
                    [candidate.user_id]
                );

                const user = locked[0];

                if (
                    !user ||
                    user.password_hash !== candidate.password_hash ||
                    user.username !== candidate.username
                ) {
                    fail(401, 'Invalid email or password.');
                }

                if (!active(user)) {
                    fail(
                        403,
                        'Your account is not active or has an unrecognized role.'
                    );
                }

                const refresh = generateRefreshToken();

                const [insert] = await connection.execute(
                    `INSERT INTO auth_sessions (
                        user_id,
                        refresh_token_hash,
                        created_at,
                        expires_at
                    )
                    VALUES (
                        ?,
                        ?,
                        UTC_TIMESTAMP(6),
                        TIMESTAMPADD(
                            SECOND,
                            ?,
                            UTC_TIMESTAMP(6)
                        )
                    )`,
                    [
                        user.user_id,
                        hashRefreshToken(refresh),
                        refreshSeconds
                    ]
                );

                return {
                    user: publicUser(user),
                    session: sessionPayload(
                        user,
                        insert.insertId,
                        refresh
                    )
                };
            }
        );

        return res.json({
            message: 'Login successful.',
            ...result
        });

    } catch (error) {
        return handleError(res, error);
    }
});

// ========================================
// REFRESH SESSION
// POST /api/auth/refresh
// ========================================

router.post('/refresh', async (req, res) => {
    try {
        const { refresh_token } = req.body || {};

        if (
            typeof refresh_token !== 'string' ||
            !/^[a-f0-9]{128}$/.test(refresh_token)
        ) {
            fail(
                401,
                'Your session has expired. Please log in again.'
            );
        }

        const hash = hashRefreshToken(refresh_token);

        const result = await transaction(
            async connection => {

                const [matches] = await connection.execute(
                    `SELECT user_id, session_id
                     FROM auth_sessions
                     WHERE refresh_token_hash = ?`,
                    [hash]
                );

                if (!matches.length) {
                    fail(
                        401,
                        'Your session has expired. Please log in again.'
                    );
                }

                const { user_id, session_id } = matches[0];

                const [users] = await connection.execute(
                    `SELECT ${USER_COLUMNS}
                     FROM users
                     WHERE user_id = ?
                     FOR UPDATE`,
                    [user_id]
                );

                const user = users[0];

                if (!active(user)) {
                    fail(403, 'Your account is not active.');
                }

                const [sessions] = await connection.execute(
                    `SELECT session_id
                     FROM auth_sessions
                     WHERE session_id = ?
                       AND user_id = ?
                       AND refresh_token_hash = ?
                       AND revoked_at IS NULL
                       AND expires_at > UTC_TIMESTAMP(6)
                     FOR UPDATE`,
                    [session_id, user_id, hash]
                );

                if (!sessions.length) {
                    fail(
                        401,
                        'Your session has expired. Please log in again.'
                    );
                }

                const refresh = generateRefreshToken();

                await connection.execute(
                    `UPDATE auth_sessions
                     SET refresh_token_hash = ?
                     WHERE session_id = ?`,
                    [
                        hashRefreshToken(refresh),
                        session_id
                    ]
                );

                return {
                    user: publicUser(user),
                    session: sessionPayload(
                        user,
                        session_id,
                        refresh
                    )
                };
            }
        );

        return res.json({
            message: 'Session refreshed successfully.',
            ...result
        });

    } catch (error) {
        return handleError(res, error);
    }
});

// ========================================
// GET CURRENT AUTHENTICATED USER
// GET /api/auth/me
// ========================================

router.get('/me', authenticateUser, (req, res) => {
    if (!active(req.user)) {
        return res.status(403).json({
            message: 'Unrecognized or inactive PBCC account.'
        });
    }

    return res.json({
        message: 'Current user retrieved successfully.',
        user: publicUser(req.user)
    });
});

// ========================================
// USER LOGOUT
// POST /api/auth/logout
// ========================================

router.post('/logout', authenticateUser, async (req, res) => {
    try {
        await pool.execute(
            `UPDATE auth_sessions
             SET revoked_at = UTC_TIMESTAMP(6)
             WHERE session_id = ?
               AND user_id = ?
               AND revoked_at IS NULL`,
            [
                req.user.session_id,
                req.user.user_id
            ]
        );

        return res.json({
            message: 'Logged out successfully.'
        });

    } catch (error) {
        return handleError(res, error);
    }
});

// ========================================
// CHANGE INITIAL PASSWORD
// POST /api/auth/change-initial-password
// ========================================

router.post(
    '/change-initial-password',
    authenticateUser,
    async (req, res) => {
        try {
            const {
                currentPassword,
                newPassword,
                confirmPassword
            } = req.body || {};

            if (
                [
                    currentPassword,
                    newPassword,
                    confirmPassword
                ].some(p => typeof p !== 'string')
            ) {
                fail(400, 'All password fields are required.');
            }

            if (
                newPassword.length < 12 ||
                Buffer.byteLength(newPassword, 'utf8') > 72
            ) {
                fail(
                    400,
                    'Your new password must contain at least 12 characters and at most 72 UTF-8 bytes.'
                );
            }

            if (newPassword !== confirmPassword) {
                fail(400, 'New passwords do not match.');
            }

            if (
                newPassword === currentPassword ||
                newPassword === 'ChangeMe1!'
            ) {
                fail(
                    400,
                    'Choose a new password different from the initial password.'
                );
            }

            await transaction(async connection => {

                const [users] = await connection.execute(
                    `SELECT ${USER_COLUMNS}, password_hash
                     FROM users
                     WHERE user_id = ?
                     FOR UPDATE`,
                    [req.user.user_id]
                );

                const user = users[0];

                if (!active(user)) {
                    fail(403, 'Your account is not active.');
                }

                const [sessions] = await connection.execute(
                    `SELECT session_id
                     FROM auth_sessions
                     WHERE session_id = ?
                       AND user_id = ?
                       AND revoked_at IS NULL
                       AND expires_at > UTC_TIMESTAMP(6)
                     FOR UPDATE`,
                    [
                        req.user.session_id,
                        user.user_id
                    ]
                );

                if (!sessions.length) {
                    fail(401, 'Invalid or expired session.');
                }

                if (Number(user.must_change_password) !== 1) {
                    fail(
                        400,
                        'Your account does not require an initial password change.'
                    );
                }

                if (
                    !(await verifyPassword(
                        currentPassword,
                        user.password_hash
                    ))
                ) {
                    fail(401, 'Current password is incorrect.');
                }

                const hash = await hashPassword(newPassword);

                await connection.execute(
                    `UPDATE users
                     SET password_hash = ?,
                         must_change_password = FALSE,
                         updated_at = UTC_TIMESTAMP(6)
                     WHERE user_id = ?`,
                    [hash, user.user_id]
                );

                await connection.execute(
                    `UPDATE auth_sessions
                     SET revoked_at = UTC_TIMESTAMP(6)
                     WHERE user_id = ?
                       AND revoked_at IS NULL`,
                    [user.user_id]
                );
            });

            return res.json({
                message:
                    'Password changed successfully. Please log in again using your new password.'
            });

        } catch (error) {
            return handleError(res, error);
        }
    }
);

// ========================================
// STUDENT AUTHORIZATION TEST
// GET /api/auth/student-test
// ========================================

router.get(
    '/student-test',
    authenticateUser,
    requireRole('Student'),
    (req, res) => {
        return res.json({
            message: 'Student access granted.',
            role: req.user.role
        });
    }
);

// ========================================
// REGISTRAR AUTHORIZATION TEST
// GET /api/auth/registrar-test
// ========================================

router.get(
    '/registrar-test',
    authenticateUser,
    requireRole('Registrar Personnel'),
    (req, res) => {
        return res.json({
            message: 'Registrar access granted.',
            role: req.user.role
        });
    }
);

module.exports = router;