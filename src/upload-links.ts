// Single-use upload URLs: the client sends file bytes with a plain HTTP PUT, so large
// files never pass through the conversation as base64 tool arguments.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import express from 'express';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { MAX_UPLOAD_BYTES, UPLOAD_PUBLIC_URL, UPLOAD_SIGNING_KEY, UPLOAD_URL_TTL_SECONDS } from './config.js';
import { fileExistsAPI, writeFileAPI, SilverBulletAPIError } from './silverbullet-api.js';
import { contentTypeFor, validateFilePath } from './file-tools.js';
import { outputSchemas } from './tool-schemas.js';
import { toolResult, toolError } from './tool-results.js';

export const UPLOAD_ROUTE = '/.mcp-upload';

export function uploadLinksEnabled(): boolean {
    return Boolean(UPLOAD_PUBLIC_URL && UPLOAD_SIGNING_KEY);
}

// p: path, t: content type, o: overwrite, e: expiry (epoch ms), n: nonce
interface Grant { p: string; t: string; o: boolean; e: number; n: string }

function sign(payload: string): string {
    return createHmac('sha256', UPLOAD_SIGNING_KEY!).update(payload).digest('base64url');
}

export function createUploadToken(grant: Grant): string {
    const payload = Buffer.from(JSON.stringify(grant)).toString('base64url');
    return `${payload}.${sign(payload)}`;
}

export function verifyUploadToken(token: string, now = Date.now()): Grant | 'invalid' | 'expired' {
    const parts = token.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) return 'invalid';
    const expected = Buffer.from(sign(parts[0]));
    const given = Buffer.from(parts[1]);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return 'invalid';
    let grant: Grant;
    try { grant = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')); } catch { return 'invalid'; }
    if (typeof grant.p !== 'string' || typeof grant.t !== 'string' || typeof grant.n !== 'string' || typeof grant.e !== 'number') return 'invalid';
    return grant.e <= now ? 'expired' : grant;
}

// Used nonces are kept until their token expires. A restart forgets them, which
// re-opens unexpired tokens for at most the TTL.
const usedNonces = new Map<string, number>();

function claimNonce(grant: Grant): boolean {
    const now = Date.now();
    for (const [nonce, expiry] of usedNonces) if (expiry <= now) usedNonces.delete(nonce);
    if (usedNonces.has(grant.n)) return false;
    usedNonces.set(grant.n, grant.e);
    return true;
}

// Must be registered before any body parser that could consume the request stream.
export function registerUploadRoute(app: express.Express): void {
    if (!uploadLinksEnabled()) return;
    app.put(`${UPLOAD_ROUTE}/:token`, express.raw({ type: () => true, limit: MAX_UPLOAD_BYTES }), async (req, res) => {
        const grant = verifyUploadToken(req.params.token);
        if (grant === 'invalid') { res.status(403).json({ error: 'Invalid upload URL' }); return; }
        if (grant === 'expired') { res.status(403).json({ error: 'Upload URL expired; request a new one with create-upload-url' }); return; }
        const body: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        if (body.length === 0) { res.status(400).json({ error: 'Empty upload body' }); return; }
        if (!claimNonce(grant)) { res.status(403).json({ error: 'Upload URL already used; request a new one with create-upload-url' }); return; }
        try {
            const revision = await writeFileAPI(grant.p, body, grant.t, { createOnly: !grant.o });
            res.status(201).json({ filename: grant.p, size: body.length, contentType: grant.t, revision, embed: `![[${grant.p}]]` });
        } catch (error) {
            // Nothing was written, so the URL stays usable for a retry.
            usedNonces.delete(grant.n);
            console.error(`[upload] Writing ${grant.p} failed:`, error);
            if (error instanceof SilverBulletAPIError && error.status === 412) {
                res.status(409).json({ error: `File ${grant.p} already exists` });
            } else {
                res.status(502).json({ error: 'Writing the file to SilverBullet failed' });
            }
        }
    });
    app.use(UPLOAD_ROUTE, (error: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
        if (error?.type === 'entity.too.large') {
            res.status(413).json({ error: `File exceeds the upload limit of ${MAX_UPLOAD_BYTES} bytes` });
            return;
        }
        next(error);
    });
}

export function registerCreateUploadUrl(server: McpServer): void {
    server.registerTool('create-upload-url', {
        title: 'Create Upload URL',
        description: `Create a single-use URL to upload a file such as an image or PDF (up to ${MAX_UPLOAD_BYTES} bytes) into the space with an HTTP PUT, e.g. with curl from a code execution sandbox. Prefer this over upload-file for anything but tiny files: the bytes go straight to the server instead of through the conversation. Returns the URL, a ready curl command and an embed snippet (![[path]]) for edit-note.`,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
        inputSchema: {
            filename: z.string().min(1).describe('Path of the file in the space, including folders and extension (e.g. "Attachments/photo.jpg"). Notes (.md) go through create-note.'),
            contentType: z.string().min(1).optional().describe('MIME type; derived from the file extension when omitted'),
            overwrite: z.boolean().default(false).describe('Whether the upload may replace an existing file'),
        },
        outputSchema: outputSchemas.uploadUrl,
    }, async ({ filename, contentType, overwrite }) => {
        try {
            const invalid = validateFilePath(filename, 'create-note');
            if (invalid) return toolError(invalid);
            if (!overwrite && await fileExistsAPI(filename)) {
                return toolError(`File ${filename} already exists. Use overwrite=true to replace it.`);
            }
            const expires = Date.now() + UPLOAD_URL_TTL_SECONDS * 1000;
            const token = createUploadToken({ p: filename, t: contentType ?? contentTypeFor(filename), o: overwrite,
                e: expires, n: randomBytes(16).toString('base64url') });
            const uploadUrl = `${UPLOAD_PUBLIC_URL}${UPLOAD_ROUTE}/${token}`;
            const curl = `curl -sS --fail-with-body -T <local-file> '${uploadUrl}'`;
            const embed = `![[${filename}]]`;
            const expiresAt = new Date(expires).toISOString();
            return toolResult({ filename, uploadUrl, method: 'PUT' as const, expiresAt, maxBytes: MAX_UPLOAD_BYTES, curl, embed },
                `Upload the file with an HTTP PUT of its raw bytes, single use, valid until ${expiresAt}:\n${curl}\n` +
                `If the request is blocked by the network, the user has to allow ${new URL(UPLOAD_PUBLIC_URL!).host} for network access in the client. ` +
                `After a successful upload, embed it in a note with edit-note: ${embed}`);
        } catch (error) {
            console.error(`[MCP Tool: create-upload-url] Error for ${filename}:`, error);
            return toolError(error);
        }
    });
}
