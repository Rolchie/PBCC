const express = require('express');

const pool = require('../config/mysql');
const authenticateUser = require('../middleware/authMiddleware');
const requireRole = require('../middleware/roleMiddleware');

const router = express.Router();

router.use(
    authenticateUser,
    requireRole('Administrator')
);

// ========================================
// ADMINISTRATOR AUDIT LOGS
// GET /api/admin/audit-logs
// ========================================

router.get('/', async (req, res) => {
    try {
        const page = Math.max(
            1,
            Number.parseInt(req.query.page, 10) || 1
        );

        const limit = 20;
        const offset = (page - 1) * limit;

        if (
            !Number.isSafeInteger(page) ||
            page > 100000
        ) {
            return res.status(400).json({
                message: 'Invalid page number.'
            });
        }

        const conditions = [];
        const parameters = [];

        // Filter by action.

        if (
            typeof req.query.action === 'string' &&
            req.query.action.trim()
        ) {
            conditions.push('a.action = ?');

            parameters.push(
                req.query.action.trim()
            );
        }

        // Filter by table name.

        if (
            typeof req.query.table_name === 'string' &&
            req.query.table_name.trim()
        ) {
            conditions.push('a.table_name = ?');

            parameters.push(
                req.query.table_name.trim()
            );
        }

        const whereClause =
            conditions.length > 0
                ? `WHERE ${conditions.join(' AND ')}`
                : '';

        // Retrieve the total number of matching records.

        const [countRows] = await pool.execute(
            `SELECT COUNT(*) AS total
             FROM audit_logs a
             ${whereClause}`,
            parameters
        );

        const total = Number(countRows[0].total);

        // Retrieve audit logs and actor usernames.

        const [logs] = await pool.execute(
            `SELECT
                a.audit_id,
                a.user_id,
                a.action,
                a.table_name,
                a.record_id,
                DATE_FORMAT(
                    a.timestamp,
                    '%Y-%m-%dT%H:%i:%s.%f'
                ) AS timestamp,
                u.username AS actor_username

             FROM audit_logs a

             LEFT JOIN users u
                ON a.user_id = u.user_id

             ${whereClause}

             ORDER BY a.audit_id DESC

             LIMIT ${limit}
             OFFSET ${offset}`,
            parameters
        );

        return res.status(200).json({
            message: 'Audit logs retrieved successfully.',
            logs,
            pagination: {
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit)
            }
        });

    } catch (error) {
        console.error(
            'Audit logs error:',
            error.message
        );

        return res.status(500).json({
            message: 'Failed to retrieve audit logs.'
        });
    }
});

module.exports = router;