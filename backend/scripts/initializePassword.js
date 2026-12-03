const pool = require('../config/mysql');
const { hashPassword } = require('../utils/auth');
const crypto = require('crypto');

async function initializePassword() {
    const userId = Number(process.argv[2]);

    if (!Number.isSafeInteger(userId) || userId < 1) {
        throw new Error(
            'Usage: node scripts/initializePassword.js USER_ID'
        );
    }

    const [users] = await pool.execute(
        `SELECT user_id, role, status, password_hash
         FROM users
         WHERE user_id = ?`,
        [userId]
    );

    if (users.length !== 1) {
        throw new Error('User account not found.');
    }

    const user = users[0];

    if (user.password_hash) {
        throw new Error(
            'This account already has a password.'
        );
    }

    if (user.status !== 'active') {
        throw new Error('User account is not active.');
    }

    const temporaryPassword =
        crypto.randomBytes(24).toString('base64url');

    const passwordHash =
        await hashPassword(temporaryPassword);

    const [result] = await pool.execute(
        `UPDATE users
         SET password_hash = ?,
             must_change_password = TRUE,
             updated_at = UTC_TIMESTAMP(6)
         WHERE user_id = ?
           AND status = 'active'
           AND (
               password_hash IS NULL
               OR password_hash = ''
           )`,
        [passwordHash, userId]
    );

    if (result.affectedRows !== 1) {
        throw new Error('Password initialization failed.');
    }

    console.log('Password initialized successfully!');
    console.log('User ID:', user.user_id);
    console.log('Role:', user.role);
    console.log('Temporary password:', temporaryPassword);
    console.log('Password change required: Yes');
}

initializePassword()
    .catch(error => {
        console.error('Error:', error.message);
        process.exitCode = 1;
    })
    .finally(async () => {
        await pool.end();
    });