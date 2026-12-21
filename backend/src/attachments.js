const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const { GridFSBucket, ObjectId } = require('mongodb');
const { Transform } = require('stream');
const { verifyToken } = require('./auth');

const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10 MB
const UNSAFE_CONTENT_TYPES = new Set([
    'text/html',
    'application/xhtml+xml',
    'image/svg+xml',
    'text/javascript',
    'application/javascript',
    'application/x-javascript',
    'text/xml',
    'application/xml'
]);

let bucket;
mongoose.connection.on('open', () => {
    bucket = new GridFSBucket(mongoose.connection.db, { bucketName: 'attachments' });
});

function getBucket() {
    if (!bucket && mongoose.connection.db) {
        bucket = new GridFSBucket(mongoose.connection.db, { bucketName: 'attachments' });
    }
    return bucket;
}

function sanitizeFilename(rawHeader) {
    let decoded = 'unnamed';
    if (typeof rawHeader === 'string' && rawHeader.trim()) {
        try {
            decoded = decodeURIComponent(rawHeader);
        } catch (_) {
            decoded = rawHeader;
        }
    }
    const cleaned = decoded.replace(/[\r\n\0/\\]/g, '_').trim();
    return cleaned || 'unnamed';
}

function safeDownloadContentType(rawType) {
    if (typeof rawType !== 'string' || !rawType.trim()) {
        return 'application/octet-stream';
    }
    const mime = rawType.split(';')[0].trim().toLowerCase();
    if (!mime || UNSAFE_CONTENT_TYPES.has(mime)) {
        return 'application/octet-stream';
    }
    return mime;
}

// Upload: Raw body stream → GridFS (no ticket required)
router.post('/attachments', verifyToken, async (req, res) => {
    try {
        const activeBucket = getBucket();
        if (!activeBucket) {
            return res.status(503).json({ message: 'Attachment storage not available' });
        }

        const filename = sanitizeFilename(req.headers['x-filename']);
        const contentType = safeDownloadContentType(req.headers['x-content-type']);
        const contentLength = parseInt(req.headers['content-length'] || '0', 10);

        if (contentLength > MAX_FILE_SIZE) {
            return res.status(413).json({ message: `File too large (max ${MAX_FILE_SIZE / 1024 / 1024} MB)` });
        }

        const uploadStream = activeBucket.openUploadStream(filename, {
            metadata: { uploadedBy: req.user.username, contentType }
        });

        // Enforce MAX_FILE_SIZE on the actual stream (cannot be bypassed via chunked encoding)
        let receivedBytes = 0;
        let abortedForSize = false;
        const abortUpload = () => {
            if (typeof uploadStream.abort === 'function') {
                uploadStream.abort().catch(() => {});
            } else {
                uploadStream.destroy();
            }
        };

        const sizeGuard = new Transform({
            transform(chunk, encoding, callback) {
                receivedBytes += chunk.length;
                if (receivedBytes > MAX_FILE_SIZE) {
                    abortedForSize = true;
                    req.unpipe(sizeGuard);
                    sizeGuard.unpipe(uploadStream);
                    abortUpload();
                    if (!res.headersSent) {
                        res.status(413).json({ message: `File too large (max ${MAX_FILE_SIZE / 1024 / 1024} MB)` });
                    }
                    req.resume(); // Drain remaining request bytes cleanly
                    return callback();
                }
                callback(null, chunk);
            }
        });

        req.on('aborted', () => {
            if (!uploadStream.writableFinished) {
                abortUpload();
            }
        });

        req.pipe(sizeGuard).pipe(uploadStream);

        uploadStream.on('finish', () => {
            if (abortedForSize || res.headersSent) return;
            res.status(201).json({
                fileId: uploadStream.id.toString(),
                filename,
                contentType,
                size: uploadStream.length,
                uploadedBy: req.user.username,
                uploadedAt: new Date()
            });
        });

        uploadStream.on('error', (err) => {
            if (abortedForSize || err.message === 'FILE_TOO_LARGE') return;
            console.error('GridFS upload error:', err);
            if (!res.headersSent) {
                res.status(500).json({ message: 'Attachment upload failed' });
            }
        });
    } catch (err) {
        console.error('Attachment upload error:', err);
        if (!res.headersSent) {
            res.status(500).json({ message: 'Attachment upload failed' });
        }
    }
});

// Download: GridFS → Response stream
router.get('/attachments/:fileId', verifyToken, async (req, res) => {
    try {
        const activeBucket = getBucket();
        if (!activeBucket) {
            return res.status(503).json({ message: 'Attachment storage not available' });
        }

        const fileId = req.params.fileId;
        if (!ObjectId.isValid(fileId)) {
            return res.status(400).json({ message: 'Invalid file ID' });
        }
        const fileObjectId = new ObjectId(fileId);

        const files = await activeBucket.find({ _id: fileObjectId }).toArray();
        if (!files || files.length === 0) {
            return res.status(404).json({ message: 'File not found' });
        }

        const file = files[0];

        // Check read permission
        const Ticket = require('./models/ticket');
        const ticket = await Ticket.findOne({ 'attachments.fileId': fileId });
        const userGroups = req.user.groups || [];

        let hasAccess = false;
        if (ticket) {
            const { canReadTicket } = require('./workflow');
            hasAccess = canReadTicket(ticket, req.user);
        } else {
            // Unassociated file - only uploader or administrator can access
            const isUploader = file.metadata?.uploadedBy === req.user.username;
            const isAdmin = userGroups.includes('Administration');
            hasAccess = isUploader || isAdmin;
        }

        if (!hasAccess) {
            return res.status(403).json({ message: 'Not authorized to access this attachment' });
        }

        res.set('Content-Type', safeDownloadContentType(file.metadata?.contentType || file.contentType));
        res.set('X-Content-Type-Options', 'nosniff');
        res.set('Content-Disposition', `attachment; filename="${encodeURIComponent(file.filename)}"`);
        res.set('Content-Length', file.length);

        const downloadStream = activeBucket.openDownloadStream(fileObjectId);
        downloadStream.pipe(res);

        downloadStream.on('error', (err) => {
            console.error('GridFS download error:', err);
            if (!res.headersSent) {
                res.status(500).json({ message: 'Attachment download failed' });
            }
        });
    } catch (err) {
        console.error('Attachment download error:', err);
        res.status(500).json({ message: 'Attachment download failed' });
    }
});

// Delete: GridFS file
router.delete('/attachments/:fileId', verifyToken, async (req, res) => {
    try {
        const activeBucket = getBucket();
        if (!activeBucket) {
            return res.status(503).json({ message: 'Attachment storage not available' });
        }

        const fileId = req.params.fileId;
        if (!ObjectId.isValid(fileId)) {
            return res.status(400).json({ message: 'Invalid file ID' });
        }
        const fileObjectId = new ObjectId(fileId);

        // Check file exists
        const files = await activeBucket.find({ _id: fileObjectId }).toArray();
        if (!files || files.length === 0) {
            return res.status(404).json({ message: 'File not found' });
        }

        // Check permission: uploader, admin, or edit access on a referencing ticket
        const file = files[0];
        const { canEdit, isAdmin } = require('./workflow');
        const Ticket = require('./models/ticket');
        const referencingTickets = await Ticket.find({ 'attachments.fileId': fileId });
        const userGroups = req.user.groups || [];

        const isUploader = file.metadata?.uploadedBy === req.user.username;
        const userIsAdmin = isAdmin(userGroups);
        const canEditReferencing = referencingTickets.some(t => canEdit(t.type, userGroups));

        if (!isUploader && !userIsAdmin && !canEditReferencing) {
            return res.status(403).json({ message: 'Not authorized to delete this attachment' });
        }

        // M4: Never mutate closed archive tickets (geschlossen.*); unlink only from matching open ticket(s)
        const requestedId = typeof req.query.ticketId === 'string' ? req.query.ticketId.trim() : '';
        const openTickets = referencingTickets.filter(t => !String(t.state || '').startsWith('geschlossen.'));
        const targetOpenIds = openTickets
            .filter(t => requestedId ? (String(t._id) === requestedId || t.id === requestedId) : openTickets.length === 1)
            .map(t => t._id);

        if (targetOpenIds.length > 0) {
            await Ticket.updateMany({ _id: { $in: targetOpenIds } }, { $pull: { attachments: { fileId } } });
        }

        const deletedCount = await deleteUnreferencedAttachmentFiles([{ fileId }]);
        res.json({ message: deletedCount > 0 ? 'Attachment deleted' : 'Attachment unlinked' });
    } catch (err) {
        console.error('Attachment delete error:', err);
        res.status(500).json({ message: 'Attachment deletion failed' });
    }
});

/**
 * Deletes GridFS files whose `fileId` is no longer referenced by any Ticket document (M3 & M4).
 */
async function deleteUnreferencedAttachmentFiles(attachments) {
    const activeBucket = Array.isArray(attachments) && attachments.length > 0 ? getBucket() : null;
    if (!activeBucket) return 0;

    const Ticket = require('./models/ticket');
    const uniqueFileIds = [...new Set(
        attachments.map(a => String(a?.fileId || '').trim()).filter(id => id && ObjectId.isValid(id))
    )];

    let deleted = 0;
    for (const fileId of uniqueFileIds) {
        if (!(await Ticket.exists({ 'attachments.fileId': fileId }))) {
            await activeBucket.delete(new ObjectId(fileId)).catch(() => {});
            deleted++;
        }
    }
    return deleted;
}

router.deleteUnreferencedAttachmentFiles = deleteUnreferencedAttachmentFiles;
module.exports = router;
