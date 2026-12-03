const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');

require('dotenv').config();

const ACCESS_SECRET = process.env.JWT_ACCESS_SECRET;
const ACCESS_EXPIRY =
    process.env.JWT_ACCESS_EXPIRES_IN || '15m';

if (!ACCESS_SECRET || ACCESS_SECRET.length < 64) {
    throw new Error('Missing or insecure JWT_ACCESS_SECRET');
}

async function hashPassword(password) {
    if (
        typeof password !== 'string' ||
        password.length < 12 ||
        Buffer.byteLength(password, 'utf8') > 72
    ) {
        throw new Error('Invalid password length');
    }

    return bcrypt.hash(password, 12);
}

async function verifyPassword(password, passwordHash) {
    if (
        !passwordHash ||
        typeof password !== 'string' ||
        Buffer.byteLength(password, 'utf8') > 72
    ) {
        return false;
    }

    return bcrypt.compare(password, passwordHash);
}

function generateAccessToken(user, sessionId) {
    return jwt.sign(
        {
            sub: String(user.user_id),
            sid: String(sessionId),
            role: user.role
        },
        ACCESS_SECRET,
        {
            algorithm: 'HS256',
            expiresIn: ACCESS_EXPIRY,
            issuer: 'pbcc-api',
            audience: 'pbcc-web'
        }
    );
}

function verifyAccessToken(token) {
    return jwt.verify(token, ACCESS_SECRET, {
        algorithms: ['HS256'],
        issuer: 'pbcc-api',
        audience: 'pbcc-web'
    });
}

function generateRefreshToken() {
    return crypto.randomBytes(64).toString('hex');
}

function hashRefreshToken(token) {
    return crypto
        .createHash('sha256')
        .update(token)
        .digest('hex');
}

module.exports = {
    hashPassword,
    verifyPassword,
    generateAccessToken,
    verifyAccessToken,
    generateRefreshToken,
    hashRefreshToken
};