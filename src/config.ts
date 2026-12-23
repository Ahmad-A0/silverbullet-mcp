// Configuration constants

export const PORT = process.env.PORT ? parseInt(process.env.PORT) : 4000;
export const SB_API_BASE_URL = (process.env.SB_API_BASE_URL || 'http://silverbullet:3000').replace(/\/$/, '');
export const SB_AUTH_TOKEN = process.env.SB_AUTH_TOKEN;
export const MCP_TOKEN = process.env.MCP_TOKEN;
// Opt-in: edit-note and search-replace-note refuse filenames that do not end in .md.
export const MD_ONLY_EDITS = process.env.MD_ONLY_EDITS === 'true';
// Largest decoded file upload-file accepts. Base64 grows it by a third on the wire.
export const MAX_UPLOAD_BYTES = process.env.MAX_UPLOAD_BYTES ? parseInt(process.env.MAX_UPLOAD_BYTES) : 10 * 1024 * 1024;
export const JSON_BODY_LIMIT = Math.ceil(MAX_UPLOAD_BYTES / 3) * 4 + 1024 * 1024;
// Optional single-use upload URLs (HTTP server only): public base URL that routes /.mcp-upload/ to this server.
export const UPLOAD_PUBLIC_URL = process.env.UPLOAD_PUBLIC_URL?.replace(/\/$/, '') || undefined;
export const UPLOAD_SIGNING_KEY = process.env.UPLOAD_SIGNING_KEY || undefined;
export const UPLOAD_URL_TTL_SECONDS = process.env.UPLOAD_URL_TTL_SECONDS ? parseInt(process.env.UPLOAD_URL_TTL_SECONDS) : 300;

export const validateConfiguration = (): void => {
    if (UPLOAD_PUBLIC_URL && (!UPLOAD_SIGNING_KEY || UPLOAD_SIGNING_KEY.length < 32)) {
        console.error(`[STARTUP] ❌ UPLOAD_PUBLIC_URL requires UPLOAD_SIGNING_KEY with at least 32 characters`);
        process.exit(1);
    }
    if (!MCP_TOKEN) {
        console.error(`[STARTUP] ❌ CRITICAL ERROR: MCP_TOKEN environment variable is required for security`);
        console.error(`[STARTUP] ❌ Please set MCP_TOKEN environment variable and restart`);
        process.exit(1);
    }
};

export const logConfiguration = (): void => {
    console.log(`[STARTUP] ===============================================`);
    console.log(`[STARTUP] SilverBullet MCP Server Starting...`);
    console.log(`[STARTUP] ===============================================`);
    console.log(`[STARTUP] Configuration:`);
    console.log(`[STARTUP] - Port: ${PORT}`);
    console.log(`[STARTUP] - SilverBullet API URL: ${SB_API_BASE_URL}`);
    console.log(`[STARTUP] - MCP Auth: ENABLED (REQUIRED FOR SECURITY)`);
    console.log(`[STARTUP] - SilverBullet Auth: ${SB_AUTH_TOKEN ? 'ENABLED' : 'DISABLED (no SB_AUTH_TOKEN)'}`);
    console.log(`[STARTUP] - Max upload size: ${MAX_UPLOAD_BYTES} bytes`);
    console.log(`[STARTUP] - Upload URLs: ${UPLOAD_PUBLIC_URL && UPLOAD_SIGNING_KEY ? `ENABLED (${UPLOAD_PUBLIC_URL}, TTL ${UPLOAD_URL_TTL_SECONDS}s)` : 'DISABLED'}`);
    console.log(`[STARTUP] - Node.js version: ${process.version}`);
    console.log(`[STARTUP] ===============================================`);
};

export const logStartupSuccess = (): void => {
    console.log(`[STARTUP] SilverBullet MCP server listening on port ${PORT}`);
    console.log(`[STARTUP] SilverBullet API base URL: ${SB_API_BASE_URL}`);
    console.log(`[STARTUP] MCP Authentication: ENABLED (MANDATORY)`);
    console.log(`[STARTUP] SilverBullet Authentication: ${SB_AUTH_TOKEN ? 'enabled' : 'disabled (SB_AUTH_TOKEN not set)'}`);
    console.log(`[STARTUP] Security: All requests require valid MCP_TOKEN`);
    console.log(`[STARTUP] Server ready to accept authenticated connections!`);
    console.log(`[STARTUP] ===============================================`);
};