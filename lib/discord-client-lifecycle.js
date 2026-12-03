'use strict';

// One lifecycle for the four permission-separated bots. SDK construction stays
// lazy in each adapter; callbacks and cleanup belong to the exact client.
const cancellations = new WeakMap();
const { isPermanentLoginFailure } = require('./optional-bot-starter');

async function destroy(client, logger, name) {
    // @discordjs/ws 1.2.x removes a CONNECTING socket's onerror handler
    // without aborting its handshake. A later ECONNRESET then kills Node,
    // even though the Discord Client has its own error handler.
    // Scope this compatibility guard to sockets owned by this exact client.
    const sockets = [];
    for (const shard of client?.ws?._ws?.strategy?.shards?.values?.() || []) {
        const socket = shard.connection;
        if (socket?.readyState !== 0 || typeof socket.on !== 'function') continue;
        const onError = error => logger.warn({ err: error, service: name, phase: 'cleanup' },
            `${name} closing gateway connection failed`);
        socket.on('error', onError);
        socket.once('close', () => socket.off('error', onError));
        sockets.push(socket);
    }
    try { await client?.destroy(); }
    catch (error) { logger.warn({ err: error, service: name, phase: 'cleanup' }, `${name} client cleanup failed`); }
    finally {
        // The SDK has detached its reconnect callbacks; stop these orphan
        // handshakes rather than leaving old clients alive behind replacements.
        for (const socket of sockets) {
            if (socket.readyState === 0) socket.terminate();
        }
    }
}

function initializeDiscordClient(bot, { token, name, label, missingMessage, createClient, logger }) {
    if (bot.ready && bot.client) return Promise.resolve();
    if (bot.initializing) return bot.initializing;
    if (!token) {
        logger.warn(missingMessage);
        return Promise.resolve();
    }
    const operation = (async () => {
        let client, timeout, onReady;
        // Capture timer functions too: tests and embedders can provide a clock.
        const schedule = setTimeout, cancelTimer = clearTimeout;
        try {
            client = createClient();
            bot.client = client;
            bot.ready = false;
            client.on('error', error => {
                logger.warn({ err: error, service: name, phase: 'gateway' }, `${name} bot connection error`);
            });
            client.on('shardError', error =>
                logger.warn({ err: error, service: name, phase: 'gateway' }, `${name} gateway shard error`));
            const ready = new Promise((resolve, reject) => {
                cancellations.set(bot, () => reject(new Error(`${name} client replaced during shutdown`)));
                onReady = () => {
                    if (bot.client !== client) return reject(new Error(`${name} client replaced before ready`));
                    if (!client.user?.tag) return reject(new Error(`${name} client ready without identity`));
                    bot.ready = true;
                    logger.info({ tag: client.user.tag }, `${label} logged in`);
                    resolve();
                };
                client.once('clientReady', onReady);
                timeout = schedule(() => reject(Object.assign(
                    new Error(`${name} login timeout (30s)`), { code: 'DISCORD_LOGIN_TIMEOUT' })), 30000);
            });
            // The executor catches synchronous login errors too. Both promises
            // get handlers in this same turn; login alone never proves ready.
            const login = new Promise(resolve => resolve(client.login(token)));
            await Promise.race([ready, login.then(() => ready)]);
        } catch (error) {
            if (bot.client === client) { bot.client = null; bot.ready = false; }
            logger[isPermanentLoginFailure(error) ? 'error' : 'warn'](
                { err: error, service: name, phase: 'login' }, `Failed to initialize ${name} bot`);
            await destroy(client, logger, name);
            throw error;
        } finally {
            cancelTimer(timeout);
            if (onReady) client?.off('clientReady', onReady);
            cancellations.delete(bot);
        }
    })();
    const pending = operation.finally(() => {
        if (bot.initializing === pending) bot.initializing = null;
    });
    bot.initializing = pending;
    return pending;
}

async function shutdownDiscordClient(bot, logger, name) {
    const client = bot.client, initializing = bot.initializing;
    bot.client = null;
    bot.ready = false;
    if (initializing) {
        cancellations.get(bot)?.();
        await initializing.catch(() => {});
    } else if (client) {
        logger.info(`Shutting down ${name}`);
        await destroy(client, logger, name);
    }
}

module.exports = { initializeDiscordClient, shutdownDiscordClient };
