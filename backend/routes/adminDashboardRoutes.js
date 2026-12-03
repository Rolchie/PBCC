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
// ADMINISTRATOR DASHBOARD STATISTICS
// GET /api/admin/dashboard/stats
// ========================================

router.get('/stats', async (req, res) => {
    try {
        const [rows] = await pool.execute(`
            SELECT
                (SELECT COUNT(*)
                 FROM users) AS totalUsers,

                (SELECT COUNT(*)
                 FROM users
                 WHERE status = 'active') AS activeAccounts,

                (SELECT COUNT(*)
                 FROM enrollments) AS subjectEnrollments,

                (SELECT COUNT(*)
                 FROM audit_logs) AS recordedActivities
        `);

        const stats = rows[0];

        return res.status(200).json({
            message:
                'Dashboard statistics retrieved successfully.',
            stats: {
                totalUsers:
                    Number(stats.totalUsers),

                activeAccounts:
                    Number(stats.activeAccounts),

                subjectEnrollments:
                    Number(stats.subjectEnrollments),

                recordedActivities:
                    Number(stats.recordedActivities)
            }
        });

    } catch (error) {
        console.error(
            'Administrator dashboard error:',
            error.message
        );

        return res.status(500).json({
            message:
                'Failed to load dashboard statistics.'
        });
    }
});

module.exports = router;