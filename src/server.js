/**
 * Server Entry Point
 */
const http = require('http');
const createApp = require('./app');
const config = require('./config');
const logger = require('./utils/logger');
const { persistErrorLog } = require('./utils/persistErrorLog');
const { testConnection, syncDatabase } = require('./database');
const { initSocket } = require('./socket');

const PORT = config.app.port;

// Start server
const startServer = async () => {
  try {
    // Test database connection
    const dbConnected = await testConnection();
    if (!dbConnected) {
      logger.error('Failed to connect to database. Exiting...');
      process.exit(1);
    }

    // Sync database (only in development)
    // Temporarily disabled to avoid index limit issues
    // if (config.app.env === 'development') {
    //   await syncDatabase({ alter: true });
    // }

    // Keep the permission catalog (src/config/accessCatalog.js) in sync with the database.
    // Idempotent; failures are logged but never block startup.
    try {
      const db = require('./models');
      const { ensureAccessControl } = require('./database/accessControl.setup');
      const result = await ensureAccessControl(db.sequelize, (m) => logger.info(m));
      if (result.created) logger.info(`Access catalog synced (${result.created} new permissions)`);
    } catch (e) {
      logger.error(`Access catalog sync failed: ${e.message}`);
    }

    const app = await createApp();

    // Create HTTP server and attach Socket.IO
    const server = http.createServer(app);
    initSocket(server);

    // Start listening
    server.listen(PORT, () => {
      logger.info(`🚀 Server started successfully`);
      logger.info(`📍 Environment: ${config.app.env}`);
      logger.info(`🌐 Server running on port ${PORT}`);
      logger.info(`🔗 API URL: http://localhost:${PORT}/api/${config.app.version}`);
      logger.info(`📚 Documentation: http://localhost:${PORT}/api/${config.app.version}/docs`);
      // Daily fleet reminders (papers, licences, services, leases).
      try { require('./services/fleet/alerts.service').start(); } catch (e) { logger.error(`Fleet reminders not started: ${e.message}`); }
    });

    // Graceful shutdown
    const gracefulShutdown = signal => {
      logger.info(`\n${signal} received. Starting graceful shutdown...`);

      server.close(async () => {
        logger.info('HTTP server closed');

        // Close database connection
        const { closeConnection } = require('./database');
        await closeConnection();

        logger.info('✅ Graceful shutdown completed');
        process.exit(0);
      });

      // Force shutdown after 30 seconds
      setTimeout(() => {
        logger.error('⚠️ Forcing shutdown after timeout');
        process.exit(1);
      }, 30000);
    };

    // Handle shutdown signals
    process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
    process.on('SIGINT', () => gracefulShutdown('SIGINT'));

    // Handle uncaught exceptions
    process.on('uncaughtException', error => {
      logger.error('Uncaught Exception:', error);
      persistErrorLog({
        statusCode: 500,
        errorName: error?.name || 'UncaughtException',
        message: error?.message || String(error),
        stack: error?.stack,
        url: 'process:uncaughtException',
      });
      gracefulShutdown('UNCAUGHT_EXCEPTION');
    });

    // Handle unhandled promise rejections
    process.on('unhandledRejection', (reason, promise) => {
      logger.error('Unhandled Rejection at:', promise, 'reason:', reason);
      const err = reason instanceof Error ? reason : new Error(String(reason));
      persistErrorLog({
        statusCode: 500,
        errorName: err.name || 'UnhandledRejection',
        message: err.message,
        stack: err.stack,
        url: 'process:unhandledRejection',
      });
      gracefulShutdown('UNHANDLED_REJECTION');
    });
  } catch (error) {
    logger.error('Failed to start server:', error);
    process.exit(1);
  }
};

// Start the server
startServer();
