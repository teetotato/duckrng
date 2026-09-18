const app = require('./app');
const logger = require('./utils/logger');

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => logger.info(`Duck RNG auth server listening on port ${PORT}`));
