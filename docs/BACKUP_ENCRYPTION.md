# Optional backup encryption / İsteğe bağlı yedek şifreleme

Backups stay plain SQLite snapshots plus a manifest by default; nothing changes for existing backups.
Encryption is opt-in and needs only Node's built-in node:crypto.

## Use / Kullanım

    npm run backup -- --encrypt                  # asks twice, without echo (TTY)
    printf '%s\n' "$PASS" | npm run backup -- --encrypt --password-stdin   # automation
    npm run restore -- finance-...sqlite.zfenc NEW_ISOLATED_TARGET.sqlite   # asks once
    npm run restore -- finance-...sqlite.zfenc NEW_ISOLATED_TARGET.sqlite --password-stdin

The password is never accepted from argv or environment variables, never logged, stored or returned. Minimum 12
characters. A lost password cannot be recovered. The web UI intentionally has no backup button: a full backup covers every
tenant of the installation, so it stays a local operator (CLI) action; the control centre shows the command.

## Format zentra-finance-encrypted-backup-v1 (*.sqlite.zfenc)

| Bytes | Content |
|---|---|
| 0-7 | ASCII magic ZFBKENC1 |
| 8-11 | header length H, uint32 big endian (64-65536) |
| 12..12+H | UTF-8 JSON header: format, kdf {name: scrypt, N, r: 8, p: 1, salt (16 B, base64)}, cipher aes-256-gcm, iv (12 B), passwordCheck (32 B), manifest (the normal finance-workbench-backup-v1 manifest incl. SHA-256 and schema version) |
| then | AES-256-GCM ciphertext of the verified snapshot |
| last 16 | GCM authentication tag |

- scrypt(password NFC, salt, 64 B), default N = 2^17, r = 8, p = 1 (about 128 MiB, under a second). Readers accept
  N between 2^14 and 2^20 only (no resource exhaustion from a forged header).
- Bytes 0-31 of the scrypt output are the AES key; bytes 32-63 key HMAC-SHA256 over a fixed label = passwordCheck.
  A wrong password is reported as BACKUP_PASSWORD_INVALID before decryption.
- The whole header is GCM additional authenticated data: any change to header, ciphertext or tag gives BACKUP_TAMPERED;
  a malformed file gives BACKUP_ENCRYPTED_INVALID. Nothing is restored in these cases.
- Creation writes a verified plain snapshot into a private stage directory (mode 0700) inside the backup folder,
  encrypts it into one 0600 file and removes the stage. Restore decrypts into a private stage next to the target, checks
  the SHA-256 from the authenticated manifest and then runs the normal verified, never-overwrite restore.
- Files are processed in memory (profiles are capped at 128 MiB). A future v2 would be a new format string; v1 readers
  refuse unknown formats with an explicit message.
