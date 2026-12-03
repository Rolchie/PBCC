const pool = require('./config/mysql');

async function testConnection() {
    try {
        const [database] = await pool.query(
            'SELECT DATABASE() AS database_name, VERSION() AS version'
        );

        console.log('MySQL connection successful!');
        console.table(database);

        const [users] = await pool.query(
            'SELECT COUNT(*) AS total_users FROM users'
        );

        console.table(users);

    } catch (error) {
        console.error('Connection failed:', error.message);
        process.exitCode = 1;
    } finally {
        await pool.end();
    }
}

testConnection();