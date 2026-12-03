const pool = require('../config/mysql');
const { verifyAccessToken } = require('../utils/auth');

async function authenticateUser(req, res, next) {
    try {
        const authHeader = req.headers.authorization;

        if (!authHeader || !authHeader.startsWith('Bearer ')) {
            return res.status(401).json({
                message: 'Authentication token is required.'
            });
        }

        const token = authHeader.slice(7).trim();

        if (!token) {
            return res.status(401).json({
                message: 'Authentication token is required.'
            });
        }

        let decoded;

        try {
            decoded = verifyAccessToken(token);
        } catch {
            return res.status(401).json({
                message: 'Invalid or expired authentication token.'
            });
        }

        if (
            typeof decoded.sub !== 'string' ||
            typeof decoded.sid !== 'string' ||
            !/^[1-9]\d*$/.test(decoded.sub) ||
            !/^[1-9]\d*$/.test(decoded.sid)
        ) {
            return res.status(401).json({
                message: 'Invalid authentication token.'
            });
        }

        const [users] = await pool.execute(
            `SELECT
                u.user_id,
                u.auth_user_id,
                u.username,
                u.role,
                u.status,
                u.must_change_password
             FROM users u
             INNER JOIN auth_sessions s
                ON s.user_id = u.user_id
             WHERE u.user_id = ?
                AND s.session_id = ?
                AND s.revoked_at IS NULL
                AND s.expires_at > UTC_TIMESTAMP(6)
             LIMIT 1`,
            [decoded.sub, decoded.sid]
        );

        if (users.length === 0) {
            return res.status(401).json({
                message: 'Invalid or expired session.'
            });
        }

        const applicationUser = users[0];

        if (
            typeof applicationUser.status !== 'string' ||
            applicationUser.status.trim().toLowerCase() !== 'active'
        ) {
            return res.status(403).json({
                message: 'User account is not active.'
            });
        }

        req.user = {
            id: applicationUser.auth_user_id,
            user_id: applicationUser.user_id,
            email: applicationUser.username,
            username: applicationUser.username,
            role: applicationUser.role,
            status: applicationUser.status,
            session_id: decoded.sid,
            must_change_password:
                Number(applicationUser.must_change_password) === 1
        };

        if (req.user.must_change_password) {
            const allowedPaths = [
                '/api/auth/me',
                '/api/auth/change-initial-password',
                '/api/auth/logout'
            ];

            const currentPath = req.originalUrl.split('?')[0];

            if (!allowedPaths.includes(currentPath)) {
                return res.status(403).json({
                    code: 'PASSWORD_CHANGE_REQUIRED',
                    message:
                        'You must change your initial password before accessing the PBCC system.'
                });
            }
        }

        next();

    } catch (error) {
        console.error('Authentication error:', error.message);

        return res.status(500).json({
            message: 'Authentication failed.'
        });
    }
}

module.exports = authenticateUser;