const fs = require('fs');
const path = require('path');
const winston = require('winston');

const logsDir = path.join(__dirname, '..', 'logs');

const transports = [];

if (process.env.NODE_ENV === 'test') {
    transports.push(new winston.transports.Console({ silent: true }));
} else {
    fs.mkdirSync(logsDir, { recursive: true });
    transports.push(
        new winston.transports.File({
            filename: path.join(logsDir, 'error.log'),
            level: 'error',
            maxsize: 5 * 1024 * 1024,
            maxFiles: 3
        }),
        new winston.transports.File({
            filename: path.join(logsDir, 'combined.log'),
            maxsize: 5 * 1024 * 1024,
            maxFiles: 3
        })
    );
    if (process.env.NODE_ENV !== 'production') {
        transports.push(new winston.transports.Console({
            format: winston.format.combine(winston.format.colorize(), winston.format.simple())
        }));
    }
}

const logger = winston.createLogger({
    level: process.env.LOG_LEVEL || 'info',
    format: winston.format.combine(
        winston.format.timestamp(),
        winston.format.errors({ stack: true }),
        winston.format.json()
    ),
    transports
});

// Adapter so morgan can write HTTP access lines through the same logger.
logger.stream = {
    write: (message) => logger.info(message.trim())
};

module.exports = logger;
