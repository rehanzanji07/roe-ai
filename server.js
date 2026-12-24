"use strict";

/* =====================================================
   ROE AI - server.js
   - SQLite database (accounts, business data, payments)
   - Real login: scrypt password hashing + HttpOnly session cookie
   - Subscription state lives on the server (browser cannot fake it)
   - Razorpay orders, signature check and webhook
   - Admin API
   Needs Node.js 22.13 or newer. No npm packages.
   ===================================================== */

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const net = require("net");
const tls = require("tls");
const zlib = require("zlib");
const os = require("os");
const { DatabaseSync } = require("node:sqlite");

/* ---------- Load .env ---------- */
(function loadEnv() {
    const file = path.join(__dirname, ".env");
    if (!fs.existsSync(file)) return;

    fs.readFileSync(file, "utf8").split(/\r?\n/).forEach((line) => {
        if (!line.trim() || line.trim().startsWith("#")) return;
        const match = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
        if (!match) return;

        let value = match[2];
        if (/^(".*"|'.*')$/.test(value)) value = value.slice(1, -1);
        if (process.env[match[1]] === undefined) process.env[match[1]] = value;
    });
})();

const PUBLIC_DIR = path.join(__dirname, "public");
const TRIAL_DAYS = 14;
const PERIOD_DAYS = 30;
const SESSION_DAYS = 30;
const MAX_DATA_BYTES = 5 * 1024 * 1024;

// The server price is the one that is charged. The browser reads these from /api/config.
const PLANS = {
    starter: { name: "Starter", price: 499, customers: 200, employees: 10, ai: false },
    business: { name: "Business", price: 999, customers: 2000, employees: 50, ai: true },
    pro: { name: "Pro", price: 1999, customers: null, employees: null, ai: true }
};
const TRIAL_LIMITS = { customers: 2000, employees: 50 };

function settings() {
    return {
        keyId: process.env.RAZORPAY_KEY_ID || "",
        keySecret: process.env.RAZORPAY_KEY_SECRET || "",
        webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET || "",
        apiBase: process.env.RAZORPAY_API_BASE || "https://api.razorpay.com/v1",
        dataDir: process.env.DATA_DIR || path.join(__dirname, "data")
    };
}

function isConfigured() {
    const cfg = settings();
    return !!(cfg.keyId && cfg.keySecret);
}

function smtpSettings() {
    const port = Number(process.env.SMTP_PORT) || 465;
    return {
        host: process.env.SMTP_HOST || "",
        port,
        user: process.env.SMTP_USER || "",
        pass: process.env.SMTP_PASS || "",
        from: process.env.SMTP_FROM || process.env.SMTP_USER || "",
        secure: process.env.SMTP_SECURE ? process.env.SMTP_SECURE === "1" : port === 465
    };
}

function emailReady() {
    const cfg = smtpSettings();
    return !!(cfg.host && cfg.from);
}

function aiSettings() {
    return {
        key: process.env.ANTHROPIC_API_KEY || "",
        model: process.env.ANTHROPIC_MODEL || "claude-haiku-5-5",
        base: (process.env.ANTHROPIC_API_BASE || "https://api.anthropic.com").replace(/\/+$/, "")
    };
}

function aiReady() {
    return !!aiSettings().key;
}

// Used inside emails. Set APP_URL in .env when the app is online.
function appUrl() {
    return (process.env.APP_URL || "http://localhost:" + (process.env.PORT || 3000)).replace(/\/+$/, "");
}

// Business details shown on the Terms, Privacy, Refund and Contact pages (set them in .env).
function legalSettings() {
    return {
        name: process.env.BUSINESS_NAME || "ROE AI",
        email: process.env.SUPPORT_EMAIL || "",
        phone: process.env.SUPPORT_PHONE || "",
        address: process.env.BUSINESS_ADDRESS || "",
        hours: process.env.SUPPORT_HOURS || "We reply within 2 working days.",
        jurisdiction: process.env.JURISDICTION || "India",
        updated: process.env.LEGAL_UPDATED || "20 December 2026"
    };
}

function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function pricingTableHtml() {
    const limit = (n) => (n === null ? "Unlimited" : String(n));
    const rows = Object.keys(PLANS).map((id) => {
        const p = PLANS[id];
        return "<tr><td>" + escapeHtml(p.name) + "</td><td>Rs. " + p.price + " per month</td><td>" + limit(p.customers) +
            "</td><td>" + limit(p.employees) + "</td><td>" + (p.ai ? "Yes" : "No") + "</td></tr>";
    }).join("");
    return "<table><thead><tr><th>Plan</th><th>Price</th><th>Customers</th><th>Employees</th><th>AI assistant</th></tr></thead><tbody>" +
        rows + "</tbody></table>";
}

function fillLegal(html) {
    const l = legalSettings();
    const need = (value, name) => value || "[set " + name + " in the .env file]";
    const values = {
        BUSINESS_NAME: l.name,
        SUPPORT_EMAIL: need(l.email, "SUPPORT_EMAIL"),
        SUPPORT_PHONE: need(l.phone, "SUPPORT_PHONE"),
        BUSINESS_ADDRESS: need(l.address, "BUSINESS_ADDRESS"),
        SUPPORT_HOURS: l.hours,
        JURISDICTION: l.jurisdiction,
        UPDATED: l.updated,
        SITE_URL: appUrl()
    };
    html = html.replace("{{PRICING_TABLE}}", pricingTableHtml());
    return html.replace(/\{\{([A-Z_]+)\}\}/g, (match, key) => (key in values ? escapeHtml(values[key]) : match));
}

let keysValid = null; // null = not checked yet, true / false after a check

/* ---------- Dates (India time) ---------- */
function todayStr() {
    return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
}

function addDays(dateStr, days) {
    const d = new Date(dateStr + "T00:00:00Z");
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
}

function daysBetween(fromStr, toStr) {
    return Math.round((Date.parse(toStr + "T00:00:00Z") - Date.parse(fromStr + "T00:00:00Z")) / 86400000);
}

/* ---------- Database ---------- */
let _db = null;

function db() {
    if (_db) return _db;

    fs.mkdirSync(settings().dataDir, { recursive: true });
    _db = new DatabaseSync(path.join(settings().dataDir, "roeai.db"));
    _db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;

        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            email TEXT NOT NULL UNIQUE,
            name TEXT NOT NULL,
            business TEXT NOT NULL,
            password_hash TEXT NOT NULL,
            role TEXT NOT NULL DEFAULT 'user',
            suspended INTEGER NOT NULL DEFAULT 0,
            must_change_password INTEGER NOT NULL DEFAULT 0,
            plan TEXT NOT NULL DEFAULT 'trial',
            sub_started TEXT,
            sub_expires TEXT,
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS sessions (
            token_hash TEXT PRIMARY KEY,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            expires_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS business_data (
            user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
            json TEXT NOT NULL,
            version INTEGER NOT NULL DEFAULT 1,
            updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS orders (
            order_id TEXT PRIMARY KEY,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            plan TEXT NOT NULL,
            amount REAL NOT NULL,
            status TEXT NOT NULL DEFAULT 'created',
            payment_id TEXT,
            created_at TEXT NOT NULL,
            paid_at TEXT
        );

        CREATE TABLE IF NOT EXISTS password_resets (
            token_hash TEXT PRIMARY KEY,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            expires_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS email_verifications (
            token_hash TEXT PRIMARY KEY,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            expires_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS payment_archive (
            id TEXT,
            email TEXT,
            business TEXT,
            payment_id TEXT,
            plan TEXT,
            amount REAL,
            method TEXT,
            period_start TEXT,
            period_end TEXT,
            created_at TEXT,
            deleted_at TEXT
        );

        CREATE TABLE IF NOT EXISTS payments (
            id TEXT PRIMARY KEY,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            order_id TEXT,
            payment_id TEXT UNIQUE,
            plan TEXT NOT NULL,
            amount REAL NOT NULL,
            method TEXT NOT NULL,
            period_start TEXT NOT NULL,
            period_end TEXT NOT NULL,
            created_at TEXT NOT NULL
        );
    `);
    const columns = _db.prepare("PRAGMA table_info(users)").all().map((c) => c.name);
    if (!columns.includes("reminder_for")) _db.exec("ALTER TABLE users ADD COLUMN reminder_for TEXT");
    if (!columns.includes("email_verified")) _db.exec("ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 1");
    if (!columns.includes("terms_accepted_at")) _db.exec("ALTER TABLE users ADD COLUMN terms_accepted_at TEXT");
    return _db;
}

function tx(fn) {
    const d = db();
    d.exec("BEGIN IMMEDIATE");
    try {
        const result = fn();
        d.exec("COMMIT");
        return result;
    } catch (err) {
        d.exec("ROLLBACK");
        throw err;
    }
}

function emptyData() {
    return {
        customers: [], orders: [], employees: [], attendance: {}, leaves: [],
        finance: [], products: [], invoices: [], counters: { order: 0, invoice: 0 }
    };
}

/* ---------- Errors, JSON helpers ---------- */
function httpError(status, message) {
    return Object.assign(new Error(message), { status });
}

function sendJSON(res, status, body, extraHeaders) {
    res.writeHead(status, Object.assign({
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff"
    }, extraHeaders || {}));
    res.end(JSON.stringify(body));
}

function readBody(req, limit) {
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks = [];

        req.on("data", (chunk) => {
            size += chunk.length;
            if (size > limit) {
                reject(httpError(413, "Request body too large"));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        req.on("error", reject);
    });
}

async function readJSON(req, limit) {
    const raw = await readBody(req, limit || 20000);
    try {
        return raw ? JSON.parse(raw) : {};
    } catch (err) {
        throw httpError(400, "Invalid JSON");
    }
}

function hmacHex(secret, text) {
    return crypto.createHmac("sha256", secret).update(text).digest("hex");
}

function sha256(text) {
    return crypto.createHash("sha256").update(text).digest("hex");
}

function safeEqual(a, b) {
    const A = Buffer.from(String(a));
    const B = Buffer.from(String(b));
    return A.length === B.length && crypto.timingSafeEqual(A, B);
}

function cleanEmail(value) {
    const email = String(value || "").trim().toLowerCase();
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        throw httpError(400, "Enter a valid email address.");
    }
    return email;
}

function cleanText(value, label, max) {
    const text = String(value || "").trim();
    if (!text) throw httpError(400, label + " is required.");
    if (text.length > (max || 100)) throw httpError(400, label + " is too long.");
    return text;
}

function cleanPassword(value) {
    const password = String(value || "");
    if (password.length < 8) throw httpError(400, "Password must be at least 8 characters.");
    if (password.length > 200) throw httpError(400, "Password is too long.");
    return password;
}

/* ---------- Passwords ---------- */
function hashPassword(password) {
    return new Promise((resolve, reject) => {
        const salt = crypto.randomBytes(16);
        crypto.scrypt(password, salt, 64, (err, key) => {
            if (err) return reject(err);
            resolve("scrypt$" + salt.toString("hex") + "$" + key.toString("hex"));
        });
    });
}

function verifyPassword(password, stored) {
    return new Promise((resolve) => {
        const parts = String(stored).split("$");
        if (parts.length !== 3) return resolve(false);
        const salt = Buffer.from(parts[1], "hex");
        const expected = Buffer.from(parts[2], "hex");
        crypto.scrypt(password, salt, expected.length, (err, key) => {
            resolve(!err && key.length === expected.length && crypto.timingSafeEqual(key, expected));
        });
    });
}

const DUMMY_HASH = "scrypt$" + "00".repeat(16) + "$" + "00".repeat(64);

/* ---------- Sessions ---------- */
function parseCookies(req) {
    const out = {};
    String(req.headers.cookie || "").split(";").forEach((part) => {
        const i = part.indexOf("=");
        if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    });
    return out;
}

function isSecure(req) {
    return req.headers["x-forwarded-proto"] === "https" || process.env.COOKIE_SECURE === "1";
}

function sessionCookie(req, token, maxAgeSeconds) {
    return "roe_session=" + encodeURIComponent(token) + "; Path=/; HttpOnly; SameSite=Lax; Max-Age=" +
        maxAgeSeconds + (isSecure(req) ? "; Secure" : "");
}

function createSession(userId) {
    const token = crypto.randomBytes(32).toString("base64url");
    db().prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
        .run(sha256(token), userId, Date.now() + SESSION_DAYS * 86400000);
    return token;
}

function currentSession(req) {
    const token = parseCookies(req).roe_session;
    if (!token) return null;

    const row = db().prepare(
        "SELECT u.*, s.expires_at AS session_expires FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?"
    ).get(sha256(token));

    if (!row || row.session_expires < Date.now() || row.suspended) return null;
    row.token_hash = sha256(token);
    return row;
}

function requireUser(req) {
    const user = currentSession(req);
    if (!user) throw httpError(401, "Please log in.");
    return user;
}

function requireAdmin(req) {
    const user = requireUser(req);
    if (user.role !== "admin") throw httpError(403, "Admin only.");
    return user;
}

/* ---------- Users and subscriptions ---------- */
function subscriptionOf(u) {
    const daysLeft = u.sub_expires ? daysBetween(todayStr(), u.sub_expires) : -1;
    const status = daysLeft < 0 ? "expired" : (u.plan === "trial" ? "trial" : "active");
    return {
        plan: u.plan,
        startedAt: u.sub_started,
        expiresAt: u.sub_expires,
        status,
        daysLeft: Math.max(daysLeft, 0)
    };
}

function publicUser(u) {
    return {
        id: u.id,
        email: u.email,
        name: u.name,
        business: u.business,
        role: u.role,
        suspended: !!u.suspended,
        mustChangePassword: !!u.must_change_password,
        emailVerified: !!u.email_verified,
        createdAt: u.created_at,
        subscription: subscriptionOf(u)
    };
}

function userPayments(userId) {
    return db().prepare(
        `SELECT id, order_id AS orderId, payment_id AS gatewayPaymentId, plan, amount, method,
                period_start AS periodStart, period_end AS periodEnd, created_at AS date
         FROM payments WHERE user_id = ? ORDER BY created_at DESC, rowid DESC`
    ).all(userId);
}

function meResponse(u) {
    return { user: Object.assign(publicUser(u), { payments: userPayments(u.id) }) };
}

function limitsFor(plan) {
    return PLANS[plan] || TRIAL_LIMITS;
}

function nextPeriod(user, planId) {
    const sub = subscriptionOf(user);
    const renewing = sub.status === "active" && user.plan === planId;
    const start = renewing ? user.sub_expires : todayStr();
    return { start, end: addDays(start, PERIOD_DAYS), renewing };
}

// Adds a paid month to the account. Safe to call twice for the same payment.
function applyPaidOrder(order, paymentId, method) {
    return tx(() => {
        if (db().prepare("SELECT 1 FROM payments WHERE payment_id = ?").get(paymentId)) return false;

        const user = db().prepare("SELECT * FROM users WHERE id = ?").get(order.user_id);
        if (!user) return false;

        const period = nextPeriod(user, order.plan);
        db().prepare(
            `INSERT INTO payments (id, user_id, order_id, payment_id, plan, amount, method, period_start, period_end, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(paymentId, user.id, order.order_id, paymentId, order.plan, order.amount, method, period.start, period.end, todayStr());

        db().prepare("UPDATE users SET plan = ?, sub_started = ?, sub_expires = ? WHERE id = ?")
            .run(order.plan, period.renewing ? user.sub_started : period.start, period.end, user.id);

        db().prepare("UPDATE orders SET status = 'paid', payment_id = ?, paid_at = ? WHERE order_id = ?")
            .run(paymentId, todayStr(), order.order_id);
        return true;
    });
}

// Deleting an account keeps a copy of its payment records (needed for accounting).
function archiveAndDeleteUser(user) {
    tx(() => {
        db().prepare(
            `INSERT INTO payment_archive (id, email, business, payment_id, plan, amount, method, period_start, period_end, created_at, deleted_at)
             SELECT id, ?, ?, payment_id, plan, amount, method, period_start, period_end, created_at, ? FROM payments WHERE user_id = ?`
        ).run(user.email, user.business, todayStr(), user.id);
        db().prepare("DELETE FROM users WHERE id = ?").run(user.id);
    });
}

function sendVerificationEmail(user) {
    const token = crypto.randomBytes(32).toString("base64url");
    tx(() => {
        db().prepare("DELETE FROM email_verifications WHERE user_id = ?").run(user.id);
        db().prepare("INSERT INTO email_verifications (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
            .run(sha256(token), user.id, Date.now() + 24 * 3600000);
    });

    const link = appUrl() + "/#verify=" + token;
    if (emailReady()) {
        sendMail(user.email, "Verify your email for ROE AI",
            "Hello " + user.name + ",\n\nPlease confirm your email address by opening this link (valid for 24 hours):\n" + link +
            "\n\nIf you did not create this account, you can ignore this email.\n\nROE AI")
            .catch((err) => console.error("Verification email failed for " + user.email + ": " + err.message));
    } else {
        console.log("Email is not set up. Verification link for " + user.email + ":\n  " + link);
    }
}

/* ---------- Admin account ---------- */
async function ensureAdmin() {
    const d = db();
    const existing = d.prepare("SELECT * FROM users WHERE role = 'admin' LIMIT 1").get();
    const reset = process.argv.includes("--reset-admin");
    if (existing && !reset) return;

    const email = (process.env.ADMIN_EMAIL || (existing && existing.email) || "admin@roeai.com").trim().toLowerCase();
    const fromEnv = !!process.env.ADMIN_PASSWORD;
    const password = process.env.ADMIN_PASSWORD || crypto.randomBytes(9).toString("base64url");
    const hash = await hashPassword(password);

    if (existing) {
        d.prepare("UPDATE users SET password_hash = ?, must_change_password = ?, email = ? WHERE id = ?")
            .run(hash, fromEnv ? 0 : 1, email, existing.id);
        d.prepare("DELETE FROM sessions WHERE user_id = ?").run(existing.id);
    } else {
        d.prepare(
            `INSERT INTO users (email, name, business, password_hash, role, must_change_password, plan, created_at)
             VALUES (?, 'Administrator', 'ROE AI', ?, 'admin', ?, 'pro', ?)`
        ).run(email, hash, fromEnv ? 0 : 1, todayStr());
    }

    console.log("\n==============================================");
    console.log(existing ? " ADMIN PASSWORD RESET" : " ADMIN ACCOUNT CREATED");
    console.log(" Email:    " + email);
    console.log(" Password: " + (fromEnv ? "(the ADMIN_PASSWORD from your .env)" : password));
    if (!fromEnv) console.log(" Save this password now. It is shown only once.");
    console.log("==============================================\n");
}

/* ---------- Email (small SMTP client, no packages) ---------- */
function isLocalHost(host) {
    return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

function createSmtpConn(socket) {
    let buffer = "";
    let pending = null;
    let failure = null;

    function tryResolve() {
        if (!pending) return;
        const lines = buffer.split(/\r?\n/);
        lines.pop(); // incomplete last line
        for (let i = 0; i < lines.length; i++) {
            if (/^\d{3}( |$)/.test(lines[i])) {
                let rest = buffer;
                for (let k = 0; k <= i; k++) rest = rest.replace(/^[^\n]*\n/, "");
                buffer = rest;
                const waiter = pending;
                pending = null;
                return waiter.resolve({ code: Number(lines[i].slice(0, 3)), text: lines.slice(0, i + 1).join("\n") });
            }
        }
    }

    const onData = (chunk) => { buffer += chunk.toString("utf8"); tryResolve(); };
    const onError = (err) => { failure = err; if (pending) { const w = pending; pending = null; w.reject(err); } };
    const onClose = () => { if (pending) { const w = pending; pending = null; w.reject(new Error("SMTP connection closed")); } };
    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);

    return {
        read() {
            return new Promise((resolve, reject) => {
                if (failure) return reject(failure);
                pending = { resolve, reject };
                tryResolve();
            });
        },
        async send(line, expected) {
            socket.write(line + "\r\n");
            const reply = await this.read();
            if (expected && !expected.includes(reply.code)) {
                throw new Error("SMTP " + reply.code + ": " + reply.text.split("\n").pop());
            }
            return reply;
        },
        detach() {
            socket.removeListener("data", onData);
            socket.removeListener("error", onError);
            socket.removeListener("close", onClose);
        }
    };
}

async function sendMail(to, subject, text) {
    const cfg = smtpSettings();
    if (!cfg.host || !cfg.from) return false;

    let socket = await new Promise((resolve, reject) => {
        const s = cfg.secure
            ? tls.connect({ host: cfg.host, port: cfg.port, servername: cfg.host }, () => resolve(s))
            : net.connect({ host: cfg.host, port: cfg.port }, () => resolve(s));
        s.once("error", reject);
    });
    socket.setTimeout(20000, () => socket.destroy(new Error("SMTP timeout")));

    let conn = createSmtpConn(socket);
    try {
        const greeting = await conn.read();
        if (greeting.code !== 220) throw new Error("SMTP greeting " + greeting.code);

        const ehlo = await conn.send("EHLO roe-ai.local", [250]);
        if (!cfg.secure && /STARTTLS/i.test(ehlo.text)) {
            await conn.send("STARTTLS", [220]);
            conn.detach();
            socket = await new Promise((resolve, reject) => {
                const secured = tls.connect({ socket, servername: cfg.host }, () => resolve(secured));
                secured.once("error", reject);
            });
            socket.setTimeout(20000, () => socket.destroy(new Error("SMTP timeout")));
            conn = createSmtpConn(socket);
            await conn.send("EHLO roe-ai.local", [250]);
        }

        if (cfg.user) {
            if (!(socket instanceof tls.TLSSocket) && !isLocalHost(cfg.host)) {
                throw new Error("Refusing to send the SMTP password without encryption");
            }
            await conn.send("AUTH PLAIN " + Buffer.from("\0" + cfg.user + "\0" + cfg.pass).toString("base64"), [235]);
        }

        const fromMatch = cfg.from.match(/<([^>]+)>/);
        await conn.send("MAIL FROM:<" + (fromMatch ? fromMatch[1] : cfg.from) + ">", [250]);
        await conn.send("RCPT TO:<" + to + ">", [250, 251]);
        await conn.send("DATA", [354]);

        const body = Buffer.from(text, "utf8").toString("base64").replace(/(.{76})/g, "$1\r\n");
        const message = [
            "From: " + cfg.from,
            "To: " + to,
            "Subject: =?UTF-8?B?" + Buffer.from(subject, "utf8").toString("base64") + "?=",
            "Date: " + new Date().toUTCString(),
            "Message-ID: <" + crypto.randomBytes(12).toString("hex") + "@roe-ai>",
            "MIME-Version: 1.0",
            "Content-Type: text/plain; charset=utf-8",
            "Content-Transfer-Encoding: base64",
            "",
            body
        ].join("\r\n");

        socket.write(message + "\r\n.\r\n");
        const done = await conn.read();
        if (done.code !== 250) throw new Error("SMTP " + done.code + ": " + done.text.split("\n").pop());
        socket.write("QUIT\r\n");
        return true;
    } finally {
        socket.destroy();
    }
}

// Emails every account whose plan ends within 3 days (once per expiry date).
async function runReminders() {
    if (!emailReady()) return 0;

    const today = todayStr();
    const rows = db().prepare(
        `SELECT * FROM users WHERE role = 'user' AND suspended = 0 AND sub_expires IS NOT NULL
         AND sub_expires >= ? AND sub_expires <= ? AND (reminder_for IS NULL OR reminder_for <> sub_expires)`
    ).all(today, addDays(today, 3));

    let sent = 0;
    for (const user of rows) {
        const days = daysBetween(today, user.sub_expires);
        const when = days === 0 ? "today" : days === 1 ? "tomorrow" : "in " + days + " days";
        const kind = user.plan === "trial" ? "free trial" : (PLANS[user.plan] ? PLANS[user.plan].name : user.plan) + " plan";
        const text = "Hello " + user.name + ",\n\nYour ROE AI " + kind + " ends " + when + " (" + user.sub_expires + ").\n" +
            "To keep using ROE AI without a break, log in and choose a plan under Subscription:\n" + appUrl() + "\n\n" +
            "Your data stays safe even if the plan ends.\n\nROE AI";
        try {
            await sendMail(user.email, "Your ROE AI " + kind + " ends " + when, text);
            db().prepare("UPDATE users SET reminder_for = ? WHERE id = ?").run(user.sub_expires, user.id);
            sent += 1;
        } catch (err) {
            console.error("Reminder email failed for " + user.email + ": " + err.message);
        }
    }
    return sent;
}

/* ---------- Daily backup of the database (keeps the last 14) ---------- */
function runBackup() {
    try {
        const dir = path.join(settings().dataDir, "backups");
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, "roeai-" + todayStr() + ".db");
        if (!fs.existsSync(file)) db().exec("VACUUM INTO '" + file.replace(/'/g, "''") + "'");

        fs.readdirSync(dir)
            .filter((f) => /^roeai-\d{4}-\d{2}-\d{2}\.db$/.test(f))
            .sort()
            .slice(0, -14)
            .forEach((f) => fs.unlinkSync(path.join(dir, f)));
    } catch (err) {
        console.error("Backup failed:", err.message);
    }
}

/* ---------- Rate limits ---------- */
const hits = new Map();

function rateLimited(key, max, windowMs) {
    const now = Date.now();
    const entry = hits.get(key) || { count: 0, reset: now + windowMs };
    if (now > entry.reset) {
        entry.count = 0;
        entry.reset = now + windowMs;
    }
    entry.count += 1;
    hits.set(key, entry);
    return entry.count > max;
}

function clientIp(req) {
    if (process.env.TRUST_PROXY === "1" && req.headers["x-forwarded-for"]) {
        return String(req.headers["x-forwarded-for"]).split(",")[0].trim();
    }
    return req.socket.remoteAddress || "unknown";
}

function startCleanup() {
    setInterval(() => {
        const now = Date.now();
        hits.forEach((entry, key) => { if (now > entry.reset) hits.delete(key); });
        try {
            db().prepare("DELETE FROM sessions WHERE expires_at < ?").run(now);
            db().prepare("DELETE FROM password_resets WHERE expires_at < ?").run(now);
            db().prepare("DELETE FROM email_verifications WHERE expires_at < ?").run(now);
        } catch (err) { /* ignore */ }
    }, 600000).unref();

    const slow = Number(process.env.REMINDER_INTERVAL_MS) || 6 * 3600 * 1000;
    setInterval(() => { runBackup(); runReminders().catch((err) => console.error("Reminders:", err.message)); }, slow).unref();
    setTimeout(() => runReminders().catch((err) => console.error("Reminders:", err.message)), 5000).unref();
}

/* ---------- Razorpay ---------- */
async function razorpayRequest(method, endpoint, body) {
    const cfg = settings();
    const auth = Buffer.from(cfg.keyId + ":" + cfg.keySecret).toString("base64");

    const res = await fetch(cfg.apiBase + endpoint, {
        method,
        headers: { Authorization: "Basic " + auth, "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined
    });

    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
        const err = new Error((json.error && json.error.description) || "Razorpay request failed");
        err.status = res.status;
        throw err;
    }
    return json;
}

async function checkRazorpayKeys() {
    if (!isConfigured()) {
        console.log("Razorpay: keys not found in .env (payments are off until you add them).");
        return;
    }
    try {
        await razorpayRequest("GET", "/orders?count=1");
        keysValid = true;
        console.log("Razorpay: keys accepted (" + (settings().keyId.startsWith("rzp_live_") ? "LIVE" : "TEST") + " mode).");
    } catch (err) {
        if (err.status === 401 || err.status === 400) {
            keysValid = false;
            console.log("Razorpay: keys REJECTED (" + err.message + "). Check RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in .env.");
        } else {
            console.log("Razorpay: could not reach Razorpay to check the keys (" + err.message + ").");
        }
    }
}

/* ---------- API ---------- */
function validateData(d) {
    if (!d || typeof d !== "object" || Array.isArray(d)) throw httpError(400, "Invalid data.");
    ["customers", "orders", "employees", "leaves", "finance", "products", "invoices"].forEach((key) => {
        if (!Array.isArray(d[key])) throw httpError(400, "Invalid data: " + key);
    });
    ["attendance", "counters"].forEach((key) => {
        if (!d[key] || typeof d[key] !== "object" || Array.isArray(d[key])) throw httpError(400, "Invalid data: " + key);
    });
}

function planConfigForClient() {
    const out = {};
    Object.keys(PLANS).forEach((id) => { out[id] = Object.assign({ id }, PLANS[id]); });
    return out;
}

async function handleApi(req, res, pathname) {
    const method = req.method;

    // Browsers cannot send JSON across sites without permission, which blocks CSRF.
    if (method !== "GET" && method !== "HEAD" && pathname !== "/api/webhook") {
        if (!String(req.headers["content-type"] || "").includes("application/json")) {
            throw httpError(415, "JSON requests only.");
        }
        const origin = req.headers.origin;
        if (origin) {
            let host = "";
            try { host = new URL(origin).host; } catch (err) { /* handled below */ }
            if (host !== req.headers.host) throw httpError(403, "Bad origin.");
        }
    }

    if (pathname === "/api/health" && method === "GET") return sendJSON(res, 200, { ok: true });

    if (pathname === "/api/config" && method === "GET") {
        return sendJSON(res, 200, {
            configured: isConfigured(),
            paymentsReady: isConfigured() && keysValid !== false,
            keysRejected: keysValid === false,
            keyId: settings().keyId || null,
            plans: planConfigForClient(),
            trialLimits: TRIAL_LIMITS,
            trialDays: TRIAL_DAYS,
            emailReady: emailReady(),
            aiReady: aiReady()
        });
    }

    /* ----- Auth ----- */
    if (pathname === "/api/auth/signup" && method === "POST") {
        const body = await readJSON(req);
        const name = cleanText(body.name, "Name");
        const business = cleanText(body.business, "Business name");
        const email = cleanEmail(body.email);
        const password = cleanPassword(body.password);
        if (body.acceptTerms !== true) throw httpError(400, "Please accept the Terms and the Privacy Policy to create an account.");

        if (db().prepare("SELECT 1 FROM users WHERE email = ?").get(email)) {
            throw httpError(409, "This email is already registered. Please log in.");
        }

        const hash = await hashPassword(password);
        const today = todayStr();
        let userId;

        try {
            tx(() => {
                const result = db().prepare(
                    `INSERT INTO users (email, name, business, password_hash, role, plan, sub_started, sub_expires, created_at, email_verified, terms_accepted_at)
                     VALUES (?, ?, ?, ?, 'user', 'trial', ?, ?, ?, ?, ?)`
                ).run(email, name, business, hash, today, addDays(today, TRIAL_DAYS), today, emailReady() ? 0 : 1, new Date().toISOString());
                userId = Number(result.lastInsertRowid);
                db().prepare("INSERT INTO business_data (user_id, json, version, updated_at) VALUES (?, ?, 1, ?)")
                    .run(userId, JSON.stringify(emptyData()), new Date().toISOString());
            });
        } catch (err) {
            if (String(err.message).includes("UNIQUE")) throw httpError(409, "This email is already registered. Please log in.");
            throw err;
        }

        const token = createSession(userId);
        const user = db().prepare("SELECT * FROM users WHERE id = ?").get(userId);
        if (!user.email_verified) sendVerificationEmail(user);
        return sendJSON(res, 200, meResponse(user), { "Set-Cookie": sessionCookie(req, token, SESSION_DAYS * 86400) });
    }

    if (pathname === "/api/auth/verify" && method === "POST") {
        if (rateLimited("verify:" + clientIp(req), 30, 60 * 60000)) throw httpError(429, "Too many attempts. Please try again later.");
        const body = await readJSON(req);
        const row = db().prepare("SELECT * FROM email_verifications WHERE token_hash = ?").get(sha256(String(body.token || "")));
        if (!row || row.expires_at < Date.now()) {
            throw httpError(400, "This verification link is invalid or has expired. Log in and use Resend email.");
        }
        tx(() => {
            db().prepare("UPDATE users SET email_verified = 1 WHERE id = ?").run(row.user_id);
            db().prepare("DELETE FROM email_verifications WHERE user_id = ?").run(row.user_id);
        });
        return sendJSON(res, 200, { ok: true });
    }

    if (pathname === "/api/me/resend-verification" && method === "POST") {
        const user = requireUser(req);
        if (user.email_verified) return sendJSON(res, 200, { ok: true, already: true });
        if (rateLimited("resend:" + user.id, 3, 60 * 60000)) throw httpError(429, "Please wait before asking for another email.");
        sendVerificationEmail(user);
        return sendJSON(res, 200, { ok: true });
    }

    if (pathname === "/api/auth/login" && method === "POST") {
        const body = await readJSON(req);
        const email = String(body.email || "").trim().toLowerCase();
        const password = String(body.password || "");

        if (rateLimited("login:" + clientIp(req) + ":" + email, 10, 10 * 60000)) {
            throw httpError(429, "Too many login attempts. Please wait a few minutes.");
        }

        const user = db().prepare("SELECT * FROM users WHERE email = ?").get(email);
        const valid = await verifyPassword(password, user ? user.password_hash : DUMMY_HASH);
        if (!user || !valid) throw httpError(401, "Incorrect email or password.");
        if (user.suspended) throw httpError(403, "This account is suspended. Please contact support.");

        const token = createSession(user.id);
        return sendJSON(res, 200, meResponse(user), { "Set-Cookie": sessionCookie(req, token, SESSION_DAYS * 86400) });
    }

    if (pathname === "/api/auth/forgot" && method === "POST") {
        const body = await readJSON(req);
        const email = String(body.email || "").trim().toLowerCase();
        const answer = { ok: true, emailReady: emailReady() };

        if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return sendJSON(res, 200, answer);
        if (rateLimited("forgot:" + clientIp(req) + ":" + email, 5, 60 * 60000)) {
            throw httpError(429, "Too many requests. Please try again later.");
        }

        const user = db().prepare("SELECT * FROM users WHERE email = ? AND suspended = 0").get(email);
        if (user) {
            const token = crypto.randomBytes(32).toString("base64url");
            tx(() => {
                db().prepare("DELETE FROM password_resets WHERE user_id = ?").run(user.id);
                db().prepare("INSERT INTO password_resets (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
                    .run(sha256(token), user.id, Date.now() + 3600000);
            });

            const link = appUrl() + "/#reset=" + token;
            if (emailReady()) {
                sendMail(user.email, "Reset your ROE AI password",
                    "Hello " + user.name + ",\n\nUse this link to choose a new password (valid for 1 hour):\n" + link +
                    "\n\nIf you did not ask for this, you can ignore this email.\n\nROE AI")
                    .catch((err) => console.error("Reset email failed for " + user.email + ": " + err.message));
            } else {
                console.log("Email is not set up. Password reset link for " + user.email + ":\n  " + link);
            }
        }
        return sendJSON(res, 200, answer);
    }

    if (pathname === "/api/auth/reset" && method === "POST") {
        if (rateLimited("reset:" + clientIp(req), 20, 60 * 60000)) throw httpError(429, "Too many attempts. Please try again later.");

        const body = await readJSON(req);
        const password = cleanPassword(body.password);
        const row = db().prepare("SELECT * FROM password_resets WHERE token_hash = ?").get(sha256(String(body.token || "")));
        if (!row || row.expires_at < Date.now()) {
            throw httpError(400, "This reset link is invalid or has expired. Please request a new one.");
        }

        const hash = await hashPassword(password);
        tx(() => {
            db().prepare("UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?").run(hash, row.user_id);
            db().prepare("DELETE FROM password_resets WHERE user_id = ?").run(row.user_id);
            db().prepare("DELETE FROM sessions WHERE user_id = ?").run(row.user_id);
        });
        return sendJSON(res, 200, { ok: true });
    }

    if (pathname === "/api/auth/logout" && method === "POST") {
        const token = parseCookies(req).roe_session;
        if (token) db().prepare("DELETE FROM sessions WHERE token_hash = ?").run(sha256(token));
        return sendJSON(res, 200, { ok: true }, { "Set-Cookie": sessionCookie(req, "", 0) });
    }

    if (pathname === "/api/me" && method === "GET") {
        return sendJSON(res, 200, meResponse(requireUser(req)));
    }

    if (pathname === "/api/me" && method === "DELETE") {
        const user = requireUser(req);
        if (user.role === "admin") throw httpError(403, "The admin account cannot be deleted here.");

        const body = await readJSON(req);
        if (!(await verifyPassword(String(body.password || ""), user.password_hash))) {
            throw httpError(400, "Password is incorrect.");
        }
        archiveAndDeleteUser(user);
        return sendJSON(res, 200, { ok: true }, { "Set-Cookie": sessionCookie(req, "", 0) });
    }

    if (pathname === "/api/me/profile" && method === "PUT") {
        const user = requireUser(req);
        const body = await readJSON(req);
        const name = cleanText(body.name, "Name");
        const business = cleanText(body.business, "Business name");
        db().prepare("UPDATE users SET name = ?, business = ? WHERE id = ?").run(name, business, user.id);
        return sendJSON(res, 200, meResponse(db().prepare("SELECT * FROM users WHERE id = ?").get(user.id)));
    }

    if (pathname === "/api/me/password" && method === "POST") {
        const user = requireUser(req);
        const body = await readJSON(req);

        if (!(await verifyPassword(String(body.current || ""), user.password_hash))) {
            throw httpError(400, "Current password is incorrect.");
        }
        const next = cleanPassword(body.next);
        if (next === String(body.current)) throw httpError(400, "Choose a password different from the current one.");

        db().prepare("UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?")
            .run(await hashPassword(next), user.id);
        db().prepare("DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?").run(user.id, user.token_hash);
        return sendJSON(res, 200, meResponse(db().prepare("SELECT * FROM users WHERE id = ?").get(user.id)));
    }

    /* ----- Business data ----- */
    if (pathname === "/api/data" && method === "GET") {
        const user = requireUser(req);
        if (user.role === "admin") throw httpError(403, "Admin accounts have no business data.");

        const row = db().prepare("SELECT json, version FROM business_data WHERE user_id = ?").get(user.id);
        if (!row) return sendJSON(res, 200, { data: emptyData(), version: 0 });
        return sendJSON(res, 200, { data: JSON.parse(row.json), version: row.version });
    }

    if (pathname === "/api/data" && (method === "PUT" || method === "POST")) {
        const user = requireUser(req);
        if (user.role === "admin") throw httpError(403, "Admin accounts have no business data.");
        if (subscriptionOf(user).status === "expired") {
            throw httpError(402, "Your subscription has expired. Renew to save changes.");
        }

        const body = await readJSON(req, MAX_DATA_BYTES);
        validateData(body.data);

        const row = db().prepare("SELECT json, version FROM business_data WHERE user_id = ?").get(user.id);
        if (row && Number(body.version) !== row.version) {
            return sendJSON(res, 409, { error: "conflict", version: row.version });
        }

        // Plan limits are enforced here, not only in the browser.
        const limits = limitsFor(user.plan);
        const previous = row ? JSON.parse(row.json) : emptyData();
        ["customers", "employees"].forEach((key) => {
            const limit = limits[key];
            const count = body.data[key].length;
            if (limit !== null && count > limit && count > previous[key].length) {
                throw httpError(422, "Your plan allows up to " + limit + " " + key + ". Upgrade to add more.");
            }
        });

        const json = JSON.stringify(body.data);
        if (json.length > MAX_DATA_BYTES) throw httpError(413, "Data is too large.");

        const nextVersion = (row ? row.version : 0) + 1;
        const result = row
            ? db().prepare("UPDATE business_data SET json = ?, version = ?, updated_at = ? WHERE user_id = ? AND version = ?")
                .run(json, nextVersion, new Date().toISOString(), user.id, row.version)
            : db().prepare("INSERT INTO business_data (user_id, json, version, updated_at) VALUES (?, ?, ?, ?)")
                .run(user.id, json, nextVersion, new Date().toISOString());

        if (row && result.changes === 0) {
            return sendJSON(res, 409, { error: "conflict", version: row.version });
        }
        return sendJSON(res, 200, { version: nextVersion });
    }

    /* ----- AI assistant ----- */
    if (pathname === "/api/assistant" && method === "POST") {
        const user = requireUser(req);
        if (user.role === "admin") throw httpError(403, "Admin accounts have no business data.");
        if (subscriptionOf(user).status === "expired") throw httpError(402, "Your subscription has expired.");
        if (PLANS[user.plan] && PLANS[user.plan].ai === false) {
            throw httpError(403, "The AI Assistant is included in the Business and Pro plans.");
        }
        if (!aiReady()) throw httpError(503, "The AI service is not set up on the server.");
        if (rateLimited("ai:" + user.id, 30, 10 * 60000)) throw httpError(429, "You are asking too fast. Please wait a few minutes.");

        const body = await readJSON(req, 40000);
        const message = cleanText(body.message, "Message", 1000);
        const context = String(body.context || "").slice(0, 12000);
        const history = (Array.isArray(body.history) ? body.history : []).slice(-6)
            .filter((h) => h && (h.role === "user" || h.role === "assistant") && typeof h.content === "string")
            .map((h) => (h.role === "user" ? "Owner: " : "Assistant: ") + h.content.slice(0, 1000));

        const prompt = "Business data (from the owner's ROE AI account):\n" + context +
            (history.length ? "\n\nEarlier in this chat:\n" + history.join("\n") : "") +
            "\n\nOwner's question: " + message;

        const ai = aiSettings();
        let aiResponse;
        try {
            aiResponse = await fetch(ai.base + "/v1/messages", {
                method: "POST",
                headers: { "x-api-key": ai.key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
                body: JSON.stringify({
                    model: ai.model,
                    max_tokens: 700,
                    system: "You are ROE AI, a friendly business assistant for a small business in India. " +
                        "Answer using ONLY the business data given. Use the rupee sign for money. Be short and clear. " +
                        "If the data does not contain the answer, say so and do not invent numbers. " +
                        "Reply in the same language the owner used (English, Hindi or Hinglish).",
                    messages: [{ role: "user", content: prompt }]
                }),
                signal: AbortSignal.timeout(30000)
            });
        } catch (err) {
            console.error("AI request failed:", err.message);
            throw httpError(502, "The AI service could not be reached. Please try again.");
        }

        const json = await aiResponse.json().catch(() => ({}));
        if (!aiResponse.ok) {
            console.error("AI error:", aiResponse.status, json.error && json.error.message);
            throw httpError(502, "The AI service could not answer right now. Please try again.");
        }

        const answer = (json.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
        return sendJSON(res, 200, { answer: answer || "Sorry, I could not find an answer." });
    }

    /* ----- Payments ----- */
    if (pathname === "/api/create-order" && method === "POST") {
        const user = requireUser(req);
        if (user.role === "admin") throw httpError(403, "Admin accounts cannot subscribe.");
        if (!isConfigured()) throw httpError(503, "Payments are not set up yet.");
        if (emailReady() && !user.email_verified) {
            throw httpError(403, "Please verify your email first. Use \"Resend email\" in the yellow banner.");
        }

        const body = await readJSON(req);
        const plan = PLANS[body.planId];
        if (!plan) throw httpError(400, "Unknown plan");

        let order;
        try {
            order = await razorpayRequest("POST", "/orders", {
                amount: plan.price * 100,
                currency: "INR",
                receipt: "roe_" + Date.now(),
                notes: { userId: String(user.id), email: user.email, planId: body.planId }
            });
        } catch (err) {
            console.error("Razorpay order error:", err.message);
            if (err.status === 401) {
                keysValid = false;
                throw httpError(502, "Razorpay rejected the keys in .env. The owner must check Key Id and Key Secret.");
            }
            throw httpError(502, "Could not start the payment. Please try again.");
        }

        db().prepare("INSERT INTO orders (order_id, user_id, plan, amount, status, created_at) VALUES (?, ?, ?, ?, 'created', ?)")
            .run(order.id, user.id, body.planId, plan.price, todayStr());

        return sendJSON(res, 200, {
            orderId: order.id,
            amount: order.amount,
            currency: order.currency,
            keyId: settings().keyId
        });
    }

    if (pathname === "/api/verify-payment" && method === "POST") {
        const user = requireUser(req);
        if (!isConfigured()) throw httpError(503, "Payments are not set up yet.");

        const body = await readJSON(req);
        const orderId = String(body.razorpay_order_id || "");
        const paymentId = String(body.razorpay_payment_id || "");
        const signature = String(body.razorpay_signature || "");
        if (!orderId || !paymentId || !signature) throw httpError(400, "Missing payment details");

        if (!safeEqual(hmacHex(settings().keySecret, orderId + "|" + paymentId), signature)) {
            throw httpError(400, "Payment signature is not valid");
        }

        const order = db().prepare("SELECT * FROM orders WHERE order_id = ?").get(orderId);
        if (!order || order.user_id !== user.id) throw httpError(404, "Order not found");

        applyPaidOrder(order, paymentId, "Razorpay");
        return sendJSON(res, 200, Object.assign({ ok: true }, meResponse(db().prepare("SELECT * FROM users WHERE id = ?").get(user.id))));
    }

    if (pathname === "/api/webhook" && method === "POST") {
        const secret = settings().webhookSecret;
        if (!secret) throw httpError(503, "Webhook secret is not configured");

        const raw = await readBody(req, 100000);
        if (!safeEqual(hmacHex(secret, raw), req.headers["x-razorpay-signature"] || "")) {
            throw httpError(400, "Invalid webhook signature");
        }

        let event;
        try { event = JSON.parse(raw); } catch (err) { throw httpError(400, "Invalid JSON"); }

        if (event.event === "payment.captured" || event.event === "order.paid") {
            const payment = event.payload && event.payload.payment && event.payload.payment.entity;
            if (payment && payment.order_id && payment.id) {
                const order = db().prepare("SELECT * FROM orders WHERE order_id = ?").get(payment.order_id);
                if (order) applyPaidOrder(order, payment.id, "Razorpay");
            }
        }
        return sendJSON(res, 200, { ok: true });
    }

    /* ----- Admin ----- */
    if (pathname === "/api/admin/overview" && method === "GET") {
        requireAdmin(req);
        const users = db().prepare("SELECT * FROM users WHERE role <> 'admin' ORDER BY id DESC").all().map(publicUser);
        const payments = db().prepare(
            `SELECT p.id, p.plan, p.amount, p.method, p.period_start AS periodStart, p.period_end AS periodEnd,
                    p.created_at AS date, u.business
             FROM payments p JOIN users u ON u.id = p.user_id
             ORDER BY p.created_at DESC, p.rowid DESC`
        ).all();
        return sendJSON(res, 200, { users, payments });
    }

    if (pathname === "/api/admin/backup" && method === "GET") {
        requireAdmin(req);
        const tmp = path.join(os.tmpdir(), "roeai-backup-" + crypto.randomBytes(6).toString("hex") + ".db");
        let file;
        try {
            db().exec("VACUUM INTO '" + tmp.replace(/'/g, "''") + "'");
            file = fs.readFileSync(tmp);
        } finally {
            try { fs.unlinkSync(tmp); } catch (err) { /* already gone */ }
        }
        res.writeHead(200, {
            "Content-Type": "application/octet-stream",
            "Content-Disposition": 'attachment; filename="roeai-backup-' + todayStr() + '.db"',
            "Cache-Control": "no-store",
            "Content-Length": file.length
        });
        return res.end(file);
    }

    const adminMatch = pathname.match(/^\/api\/admin\/users\/(\d+)(?:\/(extend|plan|suspend|reset-password))?$/);
    if (adminMatch) {
        requireAdmin(req);
        const id = Number(adminMatch[1]);
        const action = adminMatch[2];
        const target = db().prepare("SELECT * FROM users WHERE id = ? AND role <> 'admin'").get(id);
        if (!target) throw httpError(404, "Account not found.");

        if (!action && method === "DELETE") {
            archiveAndDeleteUser(target);
            return sendJSON(res, 200, { ok: true });
        }

        if (method === "POST" && action === "extend") {
            const today = todayStr();
            const base = target.sub_expires && target.sub_expires > today ? target.sub_expires : today;
            const end = addDays(base, PERIOD_DAYS);
            tx(() => {
                db().prepare(
                    `INSERT INTO payments (id, user_id, plan, amount, method, period_start, period_end, created_at)
                     VALUES (?, ?, ?, 0, 'Admin grant', ?, ?, ?)`
                ).run("GRANT-" + crypto.randomBytes(4).toString("hex").toUpperCase(), id, target.plan, base, end, today);
                db().prepare("UPDATE users SET sub_expires = ?, sub_started = COALESCE(sub_started, ?) WHERE id = ?").run(end, today, id);
            });
            return sendJSON(res, 200, { ok: true });
        }

        if (method === "POST" && action === "plan") {
            const body = await readJSON(req);
            if (body.plan !== "trial" && !PLANS[body.plan]) throw httpError(400, "Unknown plan");
            db().prepare("UPDATE users SET plan = ? WHERE id = ?").run(body.plan, id);
            return sendJSON(res, 200, { ok: true });
        }

        if (method === "POST" && action === "suspend") {
            const body = await readJSON(req);
            db().prepare("UPDATE users SET suspended = ? WHERE id = ?").run(body.suspended ? 1 : 0, id);
            if (body.suspended) db().prepare("DELETE FROM sessions WHERE user_id = ?").run(id);
            return sendJSON(res, 200, { ok: true });
        }

        if (method === "POST" && action === "reset-password") {
            const temp = crypto.randomBytes(9).toString("base64url");
            db().prepare("UPDATE users SET password_hash = ?, must_change_password = 1 WHERE id = ?")
                .run(await hashPassword(temp), id);
            db().prepare("DELETE FROM sessions WHERE user_id = ?").run(id);
            return sendJSON(res, 200, { tempPassword: temp });
        }
    }

    throw httpError(404, "Not found");
}

/* ---------- Static files ---------- */
const MIME = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".ico": "image/x-icon",
    ".txt": "text/plain; charset=utf-8"
};

const LEGAL_ROUTES = {
    "/terms": "/legal/terms.html",
    "/privacy": "/legal/privacy.html",
    "/refund": "/legal/refund.html",
    "/contact": "/legal/contact.html",
    "/about": "/legal/about.html",
    "/pricing": "/legal/pricing.html",
    "/shipping": "/legal/shipping.html"
};
const COMPRESSIBLE = new Set([".html", ".css", ".js", ".json", ".svg", ".txt"]);
const LONG_CACHE = new Set([".png", ".ico", ".svg"]);
const gzipCache = new Map();

function notFoundPage(res) {
    res.writeHead(404, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end('<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">' +
        '<title>Page not found</title><style>body{font-family:system-ui,Arial,sans-serif;background:#f3f5f9;color:#1e2638;text-align:center;padding:12vh 6vw}' +
        'a{color:#0a7366;margin:0 8px}h1{margin-bottom:6px}</style></head><body><h1>Page not found</h1>' +
        '<p>This page does not exist.</p><p><a href="/">Home</a><a href="/pricing">Pricing</a><a href="/terms">Terms</a>' +
        '<a href="/privacy">Privacy</a><a href="/contact">Contact</a></p></body></html>');
}

// If the "public" folder is missing (for example everything was uploaded to GitHub in one flat list),
// the server still works: it serves only these known website files from the main folder.
const FLAT_FILES = new Set(["index.html", "script.js", "style.css", "manifest.json", "favicon.svg", "robots.txt",
    "icon-180.png", "icon-192.png", "icon-512.png", "terms.html", "privacy.html", "refund.html", "contact.html",
    "about.html", "pricing.html", "shipping.html"]);
const LEGAL_FILES = new Set(["terms.html", "privacy.html", "refund.html", "contact.html", "about.html", "pricing.html", "shipping.html"]);

function serveStatic(req, res) {
    let pathname;
    try {
        pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
    } catch (err) {
        res.writeHead(400);
        return res.end("Bad request");
    }

    if (pathname.includes("\0")) {
        res.writeHead(400);
        return res.end("Bad request");
    }
    const routeKey = pathname.toLowerCase().replace(/\/+$/, "").replace(/\.html$/, "");
    if (LEGAL_ROUTES[routeKey]) pathname = LEGAL_ROUTES[routeKey];
    if (pathname.endsWith("/")) pathname += "index.html";

    let filePath;
    if (fs.existsSync(PUBLIC_DIR)) {
        filePath = path.normalize(path.join(PUBLIC_DIR, pathname));
        if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
            res.writeHead(403);
            return res.end("Forbidden");
        }
    } else {
        const parts = pathname.split("/").filter(Boolean);
        const name = parts[parts.length - 1];
        const shapeOk = parts.length === 1 || (parts.length === 2 && parts[0] === "legal");
        if (!name || !shapeOk || !FLAT_FILES.has(name)) {
            return notFoundPage(res);
        }
        filePath = path.join(__dirname, name);
    }

    fs.stat(filePath, (statErr, stat) => {
        if (statErr || !stat.isFile()) {
            return notFoundPage(res);
        }

        fs.readFile(filePath, (err, content) => {
            if (err) {
                return notFoundPage(res);
            }

            const ext = path.extname(filePath).toLowerCase();
            const isLegal = ext === ".html" && (pathname.startsWith("/legal/") || LEGAL_FILES.has(path.basename(filePath)));
            let body = isLegal ? Buffer.from(fillLegal(content.toString("utf8")), "utf8") : content;

            const headers = {
                "Content-Type": MIME[ext] || "application/octet-stream",
                "Cache-Control": LONG_CACHE.has(ext) || pathname === "/manifest.json" ? "public, max-age=86400" : "no-cache",
                "X-Content-Type-Options": "nosniff",
                "X-Frame-Options": "DENY",
                "Referrer-Policy": "same-origin",
                "Permissions-Policy": "camera=(), microphone=(), geolocation=()"
            };
            if (isSecure(req)) headers["Strict-Transport-Security"] = "max-age=31536000";

            if (COMPRESSIBLE.has(ext) && /\bgzip\b/.test(req.headers["accept-encoding"] || "")) {
                if (isLegal) {
                    body = zlib.gzipSync(body);
                } else {
                    const cached = gzipCache.get(filePath);
                    if (cached && cached.mtime === stat.mtimeMs) body = cached.buf;
                    else {
                        body = zlib.gzipSync(content);
                        gzipCache.set(filePath, { mtime: stat.mtimeMs, buf: body });
                    }
                }
                headers["Content-Encoding"] = "gzip";
                headers["Vary"] = "Accept-Encoding";
            }

            headers["Content-Length"] = body.length;
            res.writeHead(200, headers);
            res.end(req.method === "HEAD" ? undefined : body);
        });
    });
}

/* ---------- Server ---------- */
function createServer() {
    db();
    return http.createServer(async (req, res) => {
        try {
            const pathname = new URL(req.url, "http://localhost").pathname;

            if (pathname.startsWith("/api/")) {
                if (pathname !== "/api/webhook" && rateLimited("api:" + clientIp(req), 300, 60000)) {
                    throw httpError(429, "Too many requests. Please wait a minute.");
                }
                return await handleApi(req, res, pathname);
            }

            if (req.method !== "GET" && req.method !== "HEAD") {
                res.writeHead(405);
                return res.end("Method not allowed");
            }
            return serveStatic(req, res);
        } catch (err) {
            const status = err.status || 500;
            if (status === 500) console.error(err);
            if (!res.headersSent) {
                sendJSON(res, status, { error: status === 500 ? "Server error" : err.message });
            }
        }
    });
}

if (require.main === module) {
    (async () => {
        const port = Number(process.env.PORT) || 3000;
        db();
        await ensureAdmin();
        runBackup();
        startCleanup();

        createServer().listen(port, () => {
            console.log("ROE AI running at http://localhost:" + port);
            if (!fs.existsSync(PUBLIC_DIR)) console.log("Note: no \"public\" folder found, serving the website files from the main folder.");
            if (!process.env.SUPPORT_EMAIL || !process.env.BUSINESS_ADDRESS) {
                console.log("Legal pages: add SUPPORT_EMAIL, SUPPORT_PHONE and BUSINESS_ADDRESS to .env (Razorpay usually checks the Contact, Terms, Privacy and Refund pages).");
            }
            console.log("Email: " + (emailReady() ? "ready (" + smtpSettings().host + ")" : "not set up (password reset links are printed here instead)"));
            console.log("AI assistant: " + (aiReady() ? "ready (" + aiSettings().model + ")" : "not set up (the built-in simple assistant is used)"));
            checkRazorpayKeys();
        });
    })().catch((err) => {
        console.error("Could not start:", err);
        process.exit(1);
    });
}

module.exports = { createServer };
