import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { MAX_UPLOAD_BYTES } from './config.js';
import { deleteNoteAPI, fileExistsAPI, writeFileAPI } from './silverbullet-api.js';
import { outputSchemas } from './tool-schemas.js';
import { toolResult, toolError } from './tool-results.js';

const CONTENT_TYPES: Record<string, string> = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
    avif: 'image/avif', svg: 'image/svg+xml', bmp: 'image/bmp', ico: 'image/x-icon',
    pdf: 'application/pdf', zip: 'application/zip', json: 'application/json',
    txt: 'text/plain', csv: 'text/csv', html: 'text/html',
    mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', mp4: 'video/mp4', webm: 'video/webm',
};

export const uploadInput = {
    filename: z.string().min(1).describe('Path of the file in the space, including folders and extension (e.g. "Attachments/diagram.png"). Notes (.md) go through create-note.'),
    content: z.string().min(1).describe('File content, base64 encoded. A "data:<type>;base64," prefix is accepted.'),
    contentType: z.string().min(1).optional().describe('MIME type; derived from the file extension when omitted'),
    overwrite: z.boolean().default(false).describe('Whether to replace an existing file'),
};

export function contentTypeFor(filename: string): string {
    const extension = filename.slice(filename.lastIndexOf('.') + 1).toLowerCase();
    return CONTENT_TYPES[extension] ?? 'application/octet-stream';
}

export function validateFilePath(filename: string, noteTool: string): string | null {
    if (filename.toLowerCase().endsWith('.md')) return `Notes (.md) are handled by ${noteTool}`;
    if (filename.startsWith('/') || filename.endsWith('/')) return 'Filename must be a relative file path without leading or trailing "/"';
    if (filename.split('/').some(segment => segment === '' || segment === '.' || segment === '..')) {
        return 'Filename must not contain empty, "." or ".." path segments';
    }
    return null;
}

// Strict decoding: Buffer.from silently skips invalid characters, so validate first.
export function decodeBase64(input: string): Buffer {
    const data = input.replace(/^data:[^,]*;base64,/, '').replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(data) || data.length % 4 === 1) {
        throw new Error('Content is not valid base64');
    }
    if (Math.floor(data.length * 3 / 4) > MAX_UPLOAD_BYTES + 2) {
        throw new Error(`File exceeds the upload limit of ${MAX_UPLOAD_BYTES} bytes`);
    }
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length === 0) throw new Error('Content is empty');
    if (bytes.length > MAX_UPLOAD_BYTES) throw new Error(`File exceeds the upload limit of ${MAX_UPLOAD_BYTES} bytes`);
    return bytes;
}

export function registerFileTools(server: McpServer): void {
    server.registerTool('upload-file', {
        title: 'Upload File',
        description: 'Upload a small binary file such as an image or PDF into the space, supplied as base64. The whole file has to be written into the tool call, so for anything but tiny files use create-upload-url if it is available. Returns an embed snippet (![[path]]) to insert into a note with edit-note.',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
        inputSchema: uploadInput,
        outputSchema: outputSchemas.upload,
    }, async ({ filename, content, contentType, overwrite }) => {
        try {
            const invalid = validateFilePath(filename, 'create-note');
            if (invalid) return toolError(invalid);
            const bytes = decodeBase64(content);
            if (!overwrite && await fileExistsAPI(filename)) {
                return toolError(`File ${filename} already exists. Use overwrite=true to replace it.`);
            }
            const type = contentType ?? contentTypeFor(filename);
            const revision = await writeFileAPI(filename, bytes, type, { createOnly: !overwrite });
            const embed = `![[${filename}]]`;
            return toolResult({ filename, size: bytes.length, contentType: type, overwrite, revision, embed },
                `Uploaded ${filename} (${bytes.length} bytes, ${type}). Embed it in a note with: ${embed}`);
        } catch (error) {
            console.error(`[MCP Tool: upload-file] Error uploading ${filename}:`, error);
            return toolError(error);
        }
    });

    server.registerTool('delete-file', {
        title: 'Delete File',
        description: 'Delete a non-note file such as an image or PDF from the space, e.g. one added with upload-file. Notes (.md) go through delete-note.',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
        inputSchema: { filename: z.string().min(1).describe('Path of the file in the space, including folders and extension (e.g. "Attachments/diagram.png")') },
        outputSchema: outputSchemas.delete,
    }, async ({ filename }) => {
        try {
            const invalid = validateFilePath(filename, 'delete-note');
            if (invalid) return toolError(invalid);
            if (!await fileExistsAPI(filename)) return toolError(`File ${filename} does not exist`);
            await deleteNoteAPI(filename);
            return toolResult({ filename, deleted: true as const }, `Deleted file: ${filename}`);
        } catch (error) {
            console.error(`[MCP Tool: delete-file] Error deleting ${filename}:`, error);
            return toolError(error);
        }
    });
}
