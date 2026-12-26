"use strict";

/* ROE AI - PostgreSQL / Neon version
   Keeps authentication, subscriptions, business data, Razorpay, admin and AI APIs.
   Requires Node.js 22.13+ and npm package pg.
*/

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const net = require("net");
const tls = require("tls");
const { Pool } = require("pg");

(function loadEnv() {
    const file = path.join(__dirname, ".env");
    if (!fs.existsSync(file)) return;
    fs.readFileSync(file, "utf8").split(/\r?\n/).forEach((line) => {
        if (!line.trim() || line.trim().startsWith("#")) return;
        const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
        if (!m) return;
        let value = m[2];
        if (/^(".*"|'.*')$/.test(value)) value = value.slice(1, -1);
        if (process.env[m[1]] === undefined) process.env[m[1]] = value;
    });
})();

const PUBLIC_DIR = path.join(__dirname, "public");

function legalSettings() {
    return {
        name: process.env.BUSINESS_NAME || "ROE AI",
        email: process.env.SUPPORT_EMAIL || "[set SUPPORT_EMAIL in Render Environment]",
        phone: process.env.SUPPORT_PHONE || "[set SUPPORT_PHONE in Render Environment]",
        address: process.env.BUSINESS_ADDRESS || "[set BUSINESS_ADDRESS in Render Environment]",
        hours: process.env.SUPPORT_HOURS || "We reply within 2 working days.",
        jurisdiction: process.env.JURISDICTION || "India",
        updated: process.env.LEGAL_UPDATED || "20 December 2026"
    };
}
function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[c]));
}
function fillLegal(html) {
    const l = legalSettings();
    const values = { BUSINESS_NAME: l.name, SUPPORT_EMAIL: l.email, SUPPORT_PHONE: l.phone,
        BUSINESS_ADDRESS: l.address, SUPPORT_HOURS: l.hours, JURISDICTION: l.jurisdiction,
        UPDATED: l.updated, SITE_URL: appUrl() };
    return html.replace(/\{\{([A-Z_]+)\}\}/g, (m, key) => key in values ? escapeHtml(values[key]) : m);
}


const TRIAL_DAYS = 14;
const PERIOD_DAYS = 30;
const SESSION_DAYS = 30;
const MAX_DATA_BYTES = 5 * 1024 * 1024;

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
        apiBase: process.env.RAZORPAY_API_BASE || "https://api.razorpay.com/v1"
    };
}

function isConfigured() {
    const c = settings();
    return !!(c.keyId && c.keySecret);
}

function smtpSettings() {
    const port = Number(process.env.SMTP_PORT) || 465;
    return {
        host: process.env.SMTP_HOST || "",
        port,
        user: process.env.SMTP_USER || "",
        pass: process.env.SMTP_PASS || "",
        from: process.env.SMTP_FROM || process.env.SMTP_USER || "",
        secure: process.env.SMTP_SECURE
            ? process.env.SMTP_SECURE === "1"
            : port === 465
    };
}

function emailReady() {
    const c = smtpSettings();
    return !!(c.host && c.from);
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

function appUrl() {
    return (process.env.APP_URL || "http://localhost:" + (process.env.PORT || 3000)).replace(/\/+$/, "");
}

let keysValid = null;

function todayStr() {
    return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
}

function addDays(dateStr, days) {
    const d = new Date(dateStr + "T00:00:00Z");
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
}

function daysBetween(a, b) {
    return Math.round(
        (Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 86400000
    );
}

let pool;

function db() {
    if (pool) return pool;

    if (!process.env.DATABASE_URL) {
        throw new Error("DATABASE_URL is missing. Add your Neon connection string in Render Environment.");
    }

    pool = new Pool({
        connectionString: process.env.DATABASE_URL,
        ssl: { rejectUnauthorized: false },
        max: 5,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 15000
    });

    pool.on("error", (err) => {
        console.error("Unexpected PostgreSQL pool error:", err.message);
    });

    return pool;
}

async function query(text, values) {
    return db().query(text, values || []);
}

async function tx(fn) {
    const client = await db().connect();

    try {
        await client.query("BEGIN");
        const result = await fn(client);
        await client.query("COMMIT");
        return result;
    } catch (err) {
        await client.query("ROLLBACK");
        throw err;
    } finally {
        client.release();
    }
}

async function initDb() {
    await query(`
        CREATE TABLE IF NOT EXISTS users (
            id BIGSERIAL PRIMARY KEY,
            email TEXT NOT NULL UNIQUE,
            name TEXT NOT NULL,
            business TEXT NOT NULL,
            password_hash TEXT NOT NULL,
            role TEXT NOT NULL DEFAULT 'user',
            suspended BOOLEAN NOT NULL DEFAULT FALSE,
            must_change_password BOOLEAN NOT NULL DEFAULT FALSE,
            plan TEXT NOT NULL DEFAULT 'trial',
            sub_started DATE,
            sub_expires DATE,
            created_at DATE NOT NULL,
            reminder_for DATE
        );

        CREATE TABLE IF NOT EXISTS sessions (
            token_hash TEXT PRIMARY KEY,
            user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            expires_at BIGINT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS business_data (
            user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
            json JSONB NOT NULL,
            version INTEGER NOT NULL DEFAULT 1,
            updated_at TIMESTAMPTZ NOT NULL
        );

        CREATE TABLE IF NOT EXISTS orders (
            order_id TEXT PRIMARY KEY,
            user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            plan TEXT NOT NULL,
            amount NUMERIC(12,2) NOT NULL,
            status TEXT NOT NULL DEFAULT 'created',
            payment_id TEXT,
            created_at DATE NOT NULL,
            paid_at DATE
        );

        CREATE TABLE IF NOT EXISTS password_resets (
            token_hash TEXT PRIMARY KEY,
            user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            expires_at BIGINT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS email_verifications (
            token_hash TEXT PRIMARY KEY,
            user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            expires_at BIGINT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS payment_archive (
            id TEXT, email TEXT, business TEXT, payment_id TEXT, plan TEXT,
            amount NUMERIC(12,2), method TEXT, period_start DATE, period_end DATE,
            created_at DATE, deleted_at DATE
        );

        CREATE TABLE IF NOT EXISTS payments (
            id TEXT PRIMARY KEY,
            user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            order_id TEXT,
            payment_id TEXT UNIQUE,
            plan TEXT NOT NULL,
            amount NUMERIC(12,2) NOT NULL,
            method TEXT NOT NULL,
            period_start DATE NOT NULL,
            period_end DATE NOT NULL,
            created_at DATE NOT NULL
        );

        CREATE INDEX IF NOT EXISTS sessions_user_id_idx ON sessions(user_id);
        CREATE INDEX IF NOT EXISTS orders_user_id_idx ON orders(user_id);
        CREATE INDEX IF NOT EXISTS payments_user_id_idx ON payments(user_id);
        CREATE INDEX IF NOT EXISTS email_verifications_user_id_idx ON email_verifications(user_id);
    `);
    await query("ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT TRUE");
    await query("ALTER TABLE users ADD COLUMN IF NOT EXISTS terms_accepted_at TIMESTAMPTZ");
}

function emptyData() {
    return {
        customers: [],
        orders: [],
        employees: [],
        attendance: {},
        leaves: [],
        finance: [],
        products: [],
        invoices: [],
        counters: { order: 0, invoice: 0 }
    };
}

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

        req.on("end", () => {
            resolve(Buffer.concat(chunks).toString("utf8"));
        });

        req.on("error", reject);
    });
}

async function readJSON(req, limit) {
    const raw = await readBody(req, limit || 20000);

    try {
        return raw ? JSON.parse(raw) : {};
    } catch (_) {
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

    if (
        email.length > 254 ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    ) {
        throw httpError(400, "Enter a valid email address.");
    }

    return email;
}

function cleanText(value, label, max) {
    const s = String(value || "").trim();

    if (!s) {
        throw httpError(400, label + " is required.");
    }

    if (s.length > (max || 100)) {
        throw httpError(400, label + " is too long.");
    }

    return s;
}

function cleanPassword(value) {
    const p = String(value || "");

    if (p.length < 8) {
        throw httpError(400, "Password must be at least 8 characters.");
    }

    if (p.length > 200) {
        throw httpError(400, "Password is too long.");
    }

    return p;
}

function hashPassword(password) {
    return new Promise((resolve, reject) => {
        const salt = crypto.randomBytes(16);

        crypto.scrypt(password, salt, 64, (err, key) => {
            if (err) return reject(err);

            resolve(
                "scrypt$" +
                salt.toString("hex") +
                "$" +
                key.toString("hex")
            );
        });
    });
}

function verifyPassword(password, stored) {
    return new Promise((resolve) => {
        const parts = String(stored).split("$");

        if (parts.length !== 3) {
            return resolve(false);
        }

        const salt = Buffer.from(parts[1], "hex");
        const expected = Buffer.from(parts[2], "hex");

        crypto.scrypt(password, salt, expected.length, (err, key) => {
            resolve(
                !err &&
                key.length === expected.length &&
                crypto.timingSafeEqual(key, expected)
            );
        });
    });
}

const DUMMY_HASH =
    "scrypt$" + "00".repeat(16) + "$" + "00".repeat(64);

function parseCookies(req) {
    const out = {};

    String(req.headers.cookie || "").split(";").forEach((part) => {
        const i = part.indexOf("=");

        if (i > 0) {
            out[part.slice(0, i).trim()] =
                decodeURIComponent(part.slice(i + 1).trim());
        }
    });

    return out;
}

function isSecure(req) {
    return (
        req.headers["x-forwarded-proto"] === "https" ||
        process.env.COOKIE_SECURE === "1"
    );
}

function sessionCookie(req, token, maxAge) {
    return (
        "roe_session=" +
        encodeURIComponent(token) +
        "; Path=/; HttpOnly; SameSite=" + (isSecure(req) ? "None" : "Lax") + "; Max-Age=" +
        maxAge +
        (isSecure(req) ? "; Secure" : "")
    );
}

async function createSession(userId) {
    const token = crypto.randomBytes(32).toString("base64url");

    await query(
        "INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,$3)",
        [
            sha256(token),
            userId,
            Date.now() + SESSION_DAYS * 86400000
        ]
    );

    return token;
}

async function currentSession(req) {
    const token = parseCookies(req).roe_session;

    if (!token) return null;

    const result = await query(
        `SELECT u.*, s.expires_at AS session_expires
         FROM sessions s
         JOIN users u ON u.id=s.user_id
         WHERE s.token_hash=$1`,
        [sha256(token)]
    );

    const row = result.rows[0];

    if (
        !row ||
        Number(row.session_expires) < Date.now() ||
        row.suspended
    ) {
        return null;
    }

    row.token_hash = sha256(token);

    return row;
}

async function requireUser(req) {
    const user = await currentSession(req);

    if (!user) {
        throw httpError(401, "Please log in.");
    }

    return user;
}

async function requireAdmin(req) {
    const user = await requireUser(req);

    if (user.role !== "admin") {
        throw httpError(403, "Admin only.");
    }

    return user;
}
function subscriptionOf(u) {
    const expiry = u.sub_expires ? String(u.sub_expires).slice(0, 10) : null;
    const daysLeft = expiry ? daysBetween(todayStr(), expiry) : -1;
    const status = daysLeft < 0 ? "expired" : (u.plan === "trial" ? "trial" : "active");
    return { plan: u.plan, startedAt: u.sub_started, expiresAt: expiry, status, daysLeft: Math.max(daysLeft, 0) };
}

function publicUser(u) {
    return {
        id: u.id, email: u.email, name: u.name, business: u.business, role: u.role,
        suspended: !!u.suspended, mustChangePassword: !!u.must_change_password,
        emailVerified: !!u.email_verified,
        createdAt: u.created_at, subscription: subscriptionOf(u)
    };
}

async function userPayments(userId) {
    const r = await query(
        `SELECT id,order_id AS "orderId",payment_id AS "gatewayPaymentId",plan,amount,method,
                period_start AS "periodStart",period_end AS "periodEnd",created_at AS date
         FROM payments WHERE user_id=$1 ORDER BY created_at DESC,id DESC`, [userId]);
    return r.rows;
}

async function meResponse(u) {
    return { user: Object.assign(publicUser(u), { payments: await userPayments(u.id) }) };
}

function limitsFor(plan) { return PLANS[plan] || TRIAL_LIMITS; }

function nextPeriod(user, planId) {
    const sub = subscriptionOf(user);
    const renewing = sub.status === "active" && user.plan === planId;
    const start = renewing ? String(user.sub_expires).slice(0, 10) : todayStr();
    return { start, end: addDays(start, PERIOD_DAYS), renewing };
}

async function ensureAdmin() {
    const existingResult = await query("SELECT * FROM users WHERE role='admin' ORDER BY id LIMIT 1");
    const existing = existingResult.rows[0];
    const reset = process.argv.includes("--reset-admin");
    if (existing && !reset) return;
    const email = (process.env.ADMIN_EMAIL || (existing && existing.email) || "admin@roeai.com").trim().toLowerCase();
    const fromEnv = !!process.env.ADMIN_PASSWORD;
    const password = process.env.ADMIN_PASSWORD || crypto.randomBytes(9).toString("base64url");
    const hash = await hashPassword(password);
    if (existing) {
        await query("UPDATE users SET password_hash=$1,must_change_password=$2,email=$3 WHERE id=$4",
            [hash, !fromEnv, email, existing.id]);
        await query("DELETE FROM sessions WHERE user_id=$1", [existing.id]);
    } else {
        await query(
            `INSERT INTO users(email,name,business,password_hash,role,must_change_password,plan,created_at)
             VALUES($1,'Administrator','ROE AI',$2,'admin',$3,'pro',$4)`,
            [email, hash, !fromEnv, todayStr()]);
    }
    console.log("\n==============================================");
    console.log(existing ? " ADMIN PASSWORD RESET" : " ADMIN ACCOUNT CREATED");
    console.log(" Email:    " + email);
    console.log(" Password: " + (fromEnv ? "(the ADMIN_PASSWORD environment variable)" : password));
    if (!fromEnv) console.log(" Save this password now. It is shown only once.");
    console.log("==============================================\n");
}

/* SMTP mail helper retained */
function isLocalHost(host) { return host === "localhost" || host === "127.0.0.1" || host === "::1"; }

function createSmtpConn(socket) {
    let buffer = "", pending = null, failure = null;

    function tryResolve() {
        if (!pending) return;
        const lines = buffer.split(/\r?\n/);
        lines.pop();
        for (let i = 0; i < lines.length; i++) {
            if (/^\d{3}( |$)/.test(lines[i])) {
                const restLines = buffer.split(/\r?\n/);
                buffer = restLines.slice(i + 1).join("\r\n");
                const w = pending;
                pending = null;
                w.resolve({ code: Number(lines[i].slice(0, 3)), text: lines.slice(0, i + 1).join("\n") });
                return;
            }
        }
    }

    const onData = (c) => { buffer += c.toString("utf8"); tryResolve(); };
    const onError = (e) => { failure = e; if (pending) { const w = pending; pending = null; w.reject(e); } };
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
            if (expected && !expected.includes(reply.code)) throw new Error("SMTP " + reply.code + ": " + reply.text.split("\n").pop());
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


async function runReminders() {
    if (!emailReady()) return 0;

    const today = todayStr();
    const rows = (await query(
        `SELECT * FROM users WHERE role='user' AND suspended=FALSE AND sub_expires IS NOT NULL
         AND sub_expires >= $1::date AND sub_expires <= $2::date
         AND (reminder_for IS NULL OR reminder_for <> sub_expires)`,
        [today, addDays(today, 3)]
    )).rows;

    let sent = 0;

    for (const user of rows) {
        const expiry = String(user.sub_expires).slice(0, 10);
        const days = daysBetween(today, expiry);
        const when = days === 0 ? "today" : days === 1 ? "tomorrow" : "in " + days + " days";
        const kind = user.plan === "trial"
            ? "free trial"
            : (PLANS[user.plan] ? PLANS[user.plan].name : user.plan) + " plan";

        const mailText =
            "Hello " + user.name + ",\n\nYour ROE AI " + kind + " ends " + when +
            " (" + expiry + ").\n" +
            "To keep using ROE AI without a break, log in and choose a plan under Subscription:\n" +
            appUrl() +
            "\n\nYour data stays safe even if the plan ends.\n\nROE AI";

        try {
            await sendMail(user.email, "Your ROE AI " + kind + " ends " + when, mailText);
            await query("UPDATE users SET reminder_for=$1 WHERE id=$2", [expiry, user.id]);
            sent++;
        } catch (err) {
            console.error("Reminder email failed for " + user.email + ": " + err.message);
        }
    }

    return sent;
}

/* Rate limits and cleanup */
const hits = new Map();

function rateLimited(key, max, windowMs) {
    const now = Date.now();
    const entry = hits.get(key) || { count: 0, reset: now + windowMs };

    if (now > entry.reset) {
        entry.count = 0;
        entry.reset = now + windowMs;
    }

    entry.count++;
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
    setInterval(async () => {
        const now = Date.now();

        hits.forEach((entry, key) => {
            if (now > entry.reset) hits.delete(key);
        });

        try {
            await query("DELETE FROM sessions WHERE expires_at < $1", [now]);
            await query("DELETE FROM password_resets WHERE expires_at < $1", [now]);
            await query("DELETE FROM email_verifications WHERE expires_at < $1", [now]);
        } catch (err) {
            console.error("Cleanup failed:", err.message);
        }
    }, 600000).unref();

    const interval = Number(process.env.REMINDER_INTERVAL_MS) || 6 * 3600 * 1000;

    setInterval(
        () => runReminders().catch((e) => console.error("Reminders:", e.message)),
        interval
    ).unref();

    setTimeout(
        () => runReminders().catch((e) => console.error("Reminders:", e.message)),
        5000
    ).unref();
}

/* Razorpay */
async function razorpayRequest(method, endpoint, body) {
    const cfg = settings();
    const auth = Buffer.from(cfg.keyId + ":" + cfg.keySecret).toString("base64");

    const res = await fetch(cfg.apiBase + endpoint, {
        method,
        headers: {
            Authorization: "Basic " + auth,
            "Content-Type": "application/json"
        },
        body: body ? JSON.stringify(body) : undefined
    });

    const json = await res.json().catch(() => ({}));

    if (!res.ok) {
        const err = new Error(
            (json.error && json.error.description) || "Razorpay request failed"
        );
        err.status = res.status;
        throw err;
    }

    return json;
}

async function checkRazorpayKeys() {
    if (!isConfigured()) {
        console.log("Razorpay: keys not found (payments are off until configured).");
        return;
    }

    try {
        await razorpayRequest("GET", "/orders?count=1");
        keysValid = true;

        console.log(
            "Razorpay: keys accepted (" +
            (settings().keyId.startsWith("rzp_live_") ? "LIVE" : "TEST") +
            " mode)."
        );
    } catch (err) {
        if (err.status === 401 || err.status === 400) {
            keysValid = false;
            console.log("Razorpay: keys REJECTED. Check RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET.");
        } else {
            console.log("Razorpay: could not check keys (" + err.message + ").");
        }
    }
}


async function sendVerificationEmail(user) {
    const token = crypto.randomBytes(32).toString("base64url");
    await tx(async (client) => {
        await client.query("DELETE FROM email_verifications WHERE user_id=$1", [user.id]);
        await client.query("INSERT INTO email_verifications(token_hash,user_id,expires_at) VALUES($1,$2,$3)",
            [sha256(token), user.id, Date.now() + 24 * 3600000]);
    });
    const link = appUrl() + "/#verify=" + token;
    if (emailReady()) {
        sendMail(user.email, "Verify your email for ROE AI", "Hello " + user.name + ",\n\nPlease confirm your email address by opening this link (valid for 24 hours):\n" + link + "\n\nROE AI")
            .catch((err) => console.error("Verification email failed for " + user.email + ": " + err.message));
    } else console.log("Email is not set up. Verification link for " + user.email + ":\n  " + link);
}

async function archiveAndDeleteUser(user) {
    await tx(async (client) => {
        await client.query(`INSERT INTO payment_archive(id,email,business,payment_id,plan,amount,method,period_start,period_end,created_at,deleted_at)
            SELECT id,$1,$2,payment_id,plan,amount,method,period_start,period_end,created_at,$3 FROM payments WHERE user_id=$4`,
            [user.email, user.business, todayStr(), user.id]);
        await client.query("DELETE FROM users WHERE id=$1", [user.id]);
    });
}

async function applyPaidOrder(order, paymentId, method) {
    return tx(async (client) => {
        const prior = await client.query("SELECT 1 FROM payments WHERE payment_id=$1", [paymentId]);
        if (prior.rowCount) return false;
        const ur = await client.query("SELECT * FROM users WHERE id=$1 FOR UPDATE", [order.user_id]);
        const user = ur.rows[0];
        if (!user) return false;
        const period = nextPeriod(user, order.plan);
        const inserted = await client.query(`INSERT INTO payments(id,user_id,order_id,payment_id,plan,amount,method,period_start,period_end,created_at)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING RETURNING id`,
            [paymentId, user.id, order.order_id, paymentId, order.plan, order.amount, method, period.start, period.end, todayStr()]);
        if (!inserted.rowCount) return false;
        await client.query("UPDATE users SET plan=$1,sub_started=$2,sub_expires=$3 WHERE id=$4",
            [order.plan, period.renewing ? user.sub_started : period.start, period.end, user.id]);
        await client.query("UPDATE orders SET status='paid',payment_id=$1,paid_at=$2 WHERE order_id=$3", [paymentId, todayStr(), order.order_id]);
        return true;
    });
}

/* API helpers */
function validateData(d) {
    if (!d || typeof d !== "object" || Array.isArray(d)) {
        throw httpError(400, "Invalid data.");
    }

    ["customers", "orders", "employees", "leaves", "finance", "products", "invoices"].forEach((k) => {
        if (!Array.isArray(d[k])) throw httpError(400, "Invalid data: " + k);
    });

    ["attendance", "counters"].forEach((k) => {
        if (!d[k] || typeof d[k] !== "object" || Array.isArray(d[k])) {
            throw httpError(400, "Invalid data: " + k);
        }
    });
}

function planConfigForClient() {
    const out = {};

    Object.keys(PLANS).forEach((id) => {
        out[id] = Object.assign({ id }, PLANS[id]);
    });

    return out;
}

async function handleApi(req, res, pathname) {
    const method = req.method;

    if (method !== "GET" && method !== "HEAD" && pathname !== "/api/webhook") {
        if (!String(req.headers["content-type"] || "").includes("application/json")) {
            throw httpError(415, "JSON requests only.");
        }

        const origin = req.headers.origin;

        if (origin) {
            let host = "";

            try {
                host = new URL(origin).host;
            } catch (_) {}

            const allowed = new Set([req.headers.host, ...(process.env.FRONTEND_URL ? [new URL(process.env.FRONTEND_URL).host] : [])]);
            if (!allowed.has(host)) throw httpError(403, "Bad origin.");
        }
    }

    if (pathname === "/api/health" && method === "GET") {
        await query("SELECT 1");

        return sendJSON(res, 200, {
            ok: true,
            database: "connected"
        });
    }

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

    if (pathname === "/api/auth/signup" && method === "POST") {
        const body = await readJSON(req);

        const name = cleanText(body.name, "Name");
        const business = cleanText(body.business, "Business name");
        const email = cleanEmail(body.email);
        const password = cleanPassword(body.password);
        if (body.acceptTerms !== true) throw httpError(400, "Please accept the Terms and Privacy Policy to create an account.");
        const hash = await hashPassword(password);
        const today = todayStr();

        let userId;

        try {
            userId = await tx(async (client) => {
                const u = await client.query(
                    `INSERT INTO users(email,name,business,password_hash,role,plan,sub_started,sub_expires,created_at,email_verified,terms_accepted_at)
                     VALUES($1,$2,$3,$4,'user','trial',$5::date,$6::date,$5::date,$7,$8)
                     RETURNING id`,
                    [email, name, business, hash, today, addDays(today, TRIAL_DAYS), !emailReady(), new Date().toISOString()]
                );

                const id = u.rows[0].id;

                await client.query(
                    "INSERT INTO business_data(user_id,json,version,updated_at) VALUES($1,$2::jsonb,1,NOW())",
                    [id, JSON.stringify(emptyData())]
                );

                return id;
            });
        } catch (err) {
            if (err.code === "23505") {
                throw httpError(409, "This email is already registered. Please log in.");
            }

            throw err;
        }

        const token = await createSession(userId);
        const user = (await query("SELECT * FROM users WHERE id=$1", [userId])).rows[0];
        if (!user.email_verified) await sendVerificationEmail(user);

        return sendJSON(
            res,
            200,
            await meResponse(user),
            { "Set-Cookie": sessionCookie(req, token, SESSION_DAYS * 86400) }
        );
    }

    if (pathname === "/api/auth/login" && method === "POST") {
        const body = await readJSON(req);
        const email = String(body.email || "").trim().toLowerCase();
        const password = String(body.password || "");

        if (rateLimited("login:" + clientIp(req) + ":" + email, 10, 600000)) {
            throw httpError(429, "Too many login attempts. Please wait a few minutes.");
        }

        const user = (await query("SELECT * FROM users WHERE email=$1", [email])).rows[0];
        const valid = await verifyPassword(
            password,
            user ? user.password_hash : DUMMY_HASH
        );

        if (!user || !valid) {
            throw httpError(401, "Incorrect email or password.");
        }

        if (user.suspended) {
            throw httpError(403, "This account is suspended. Please contact support.");
        }

        const token = await createSession(user.id);
                return sendJSON(res, 200, await meResponse(user), { "Set-Cookie": sessionCookie(req, token, SESSION_DAYS * 86400) });
    }

    if (pathname === "/api/auth/verify" && method === "POST") {
        if (rateLimited("verify:" + clientIp(req), 30, 3600000)) throw httpError(429, "Too many attempts. Please try again later.");
        const body = await readJSON(req);
        const row = (await query("SELECT * FROM email_verifications WHERE token_hash=$1", [sha256(String(body.token || ""))])).rows[0];
        if (!row || Number(row.expires_at) < Date.now()) throw httpError(400, "This verification link is invalid or has expired. Log in and use Resend email.");
        await tx(async (client) => {
            await client.query("UPDATE users SET email_verified=TRUE WHERE id=$1", [row.user_id]);
            await client.query("DELETE FROM email_verifications WHERE user_id=$1", [row.user_id]);
        });
        return sendJSON(res, 200, { ok: true });
    }

    if (pathname === "/api/me/resend-verification" && method === "POST") {
        const user = await requireUser(req);
        if (user.email_verified) return sendJSON(res, 200, { ok: true, already: true });
        if (rateLimited("resend:" + user.id, 3, 3600000)) throw httpError(429, "Please wait before asking for another email.");
        await sendVerificationEmail(user);
        return sendJSON(res, 200, { ok: true });
    }

    if (pathname === "/api/auth/forgot" && method === "POST") {
        const body = await readJSON(req);
        const email = String(body.email || "").trim().toLowerCase();
        const answer = { ok: true, emailReady: emailReady() };
        if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return sendJSON(res, 200, answer);
        if (rateLimited("forgot:" + clientIp(req) + ":" + email, 5, 3600000)) throw httpError(429, "Too many requests. Please try again later.");
        const user = (await query("SELECT * FROM users WHERE email=$1 AND suspended=FALSE", [email])).rows[0];
        if (user) {
            const token = crypto.randomBytes(32).toString("base64url");
            await tx(async (client) => {
                await client.query("DELETE FROM password_resets WHERE user_id=$1", [user.id]);
                await client.query("INSERT INTO password_resets(token_hash,user_id,expires_at) VALUES($1,$2,$3)",
                    [sha256(token), user.id, Date.now() + 3600000]);
            });
            const link = appUrl() + "/#reset=" + token;
            const mailText = "Hello " + user.name + ",\n\nUse this link to choose a new password (valid for 1 hour):\n" + link +
                "\n\nIf you did not ask for this, you can ignore this email.\n\nROE AI";
            if (emailReady()) sendMail(user.email, "Reset your ROE AI password", mailText)
                .catch((err) => console.error("Reset email failed:", err.message));
            else console.log("Email is not set up. Password reset link for " + user.email + ":\n  " + link);
        }
        return sendJSON(res, 200, answer);
    }

    if (pathname === "/api/auth/reset" && method === "POST") {
        if (rateLimited("reset:" + clientIp(req), 20, 3600000)) throw httpError(429, "Too many attempts. Please try again later.");
        const body = await readJSON(req);
        const password = cleanPassword(body.password);
        const row = (await query("SELECT * FROM password_resets WHERE token_hash=$1", [sha256(String(body.token || ""))])).rows[0];
        if (!row || Number(row.expires_at) < Date.now()) throw httpError(400, "This reset link is invalid or has expired. Please request a new one.");
        const hash = await hashPassword(password);
        await tx(async (client) => {
            await client.query("UPDATE users SET password_hash=$1,must_change_password=FALSE WHERE id=$2", [hash, row.user_id]);
            await client.query("DELETE FROM password_resets WHERE user_id=$1", [row.user_id]);
            await client.query("DELETE FROM sessions WHERE user_id=$1", [row.user_id]);
        });
        return sendJSON(res, 200, { ok: true });
    }

    if (pathname === "/api/auth/logout" && method === "POST") {
        const token = parseCookies(req).roe_session;
        if (token) await query("DELETE FROM sessions WHERE token_hash=$1", [sha256(token)]);
        return sendJSON(res, 200, { ok: true }, { "Set-Cookie": sessionCookie(req, "", 0) });
    }
    if (pathname === "/api/me" && method === "GET") return sendJSON(res, 200, await meResponse(await requireUser(req)));

    if (pathname === "/api/me" && method === "DELETE") {
        const user = await requireUser(req);
        if (user.role === "admin") throw httpError(403, "The admin account cannot be deleted here.");
        const body = await readJSON(req);
        if (!(await verifyPassword(String(body.password || ""), user.password_hash))) throw httpError(400, "Password is incorrect.");
        await archiveAndDeleteUser(user);
        return sendJSON(res, 200, { ok: true }, { "Set-Cookie": sessionCookie(req, "", 0) });
    }

    if (pathname === "/api/me/profile" && method === "PUT") {
        const user = await requireUser(req);
        const body = await readJSON(req);
        await query("UPDATE users SET name=$1,business=$2 WHERE id=$3",
            [cleanText(body.name, "Name"), cleanText(body.business, "Business name"), user.id]);
        const updated = (await query("SELECT * FROM users WHERE id=$1", [user.id])).rows[0];
        return sendJSON(res, 200, await meResponse(updated));
    }

    if (pathname === "/api/me/password" && method === "POST") {
        const user = await requireUser(req);
        const body = await readJSON(req);
        if (!(await verifyPassword(String(body.current || ""), user.password_hash))) throw httpError(400, "Current password is incorrect.");
        const next = cleanPassword(body.next);
        if (next === String(body.current)) throw httpError(400, "Choose a password different from the current one.");
        await query("UPDATE users SET password_hash=$1,must_change_password=FALSE WHERE id=$2", [await hashPassword(next), user.id]);
        await query("DELETE FROM sessions WHERE user_id=$1 AND token_hash<>$2", [user.id, user.token_hash]);
        const updated = (await query("SELECT * FROM users WHERE id=$1", [user.id])).rows[0];
        return sendJSON(res, 200, await meResponse(updated));
    }

    if (pathname === "/api/data" && method === "GET") {
        const user = await requireUser(req);
        if (user.role === "admin") throw httpError(403, "Admin accounts have no business data.");
        const row = (await query("SELECT json,version FROM business_data WHERE user_id=$1", [user.id])).rows[0];
        return sendJSON(res, 200, row ? { data: row.json, version: row.version } : { data: emptyData(), version: 0 });
    }

    if (pathname === "/api/data" && (method === "PUT" || method === "POST")) {
        const user = await requireUser(req);
        if (user.role === "admin") throw httpError(403, "Admin accounts have no business data.");
        if (subscriptionOf(user).status === "expired") throw httpError(402, "Your subscription has expired. Renew to save changes.");
        const body = await readJSON(req, MAX_DATA_BYTES);
        validateData(body.data);
        const row = (await query("SELECT json,version FROM business_data WHERE user_id=$1", [user.id])).rows[0];
        if (row && Number(body.version) !== row.version) return sendJSON(res, 409, { error: "conflict", version: row.version });
        const limits = limitsFor(user.plan);
        const previous = row ? row.json : emptyData();
        ["customers", "employees"].forEach((key) => {
            const limit = limits[key], count = body.data[key].length;
            if (limit !== null && count > limit && count > previous[key].length) throw httpError(422, "Your plan allows up to " + limit + " " + key + ". Upgrade to add more.");
        });
        const json = JSON.stringify(body.data);
        if (Buffer.byteLength(json, "utf8") > MAX_DATA_BYTES) throw httpError(413, "Data is too large.");
        const nextVersion = (row ? row.version : 0) + 1;
        if (row) {
            const updated = await query(
                "UPDATE business_data SET json=$1::jsonb,version=$2,updated_at=NOW() WHERE user_id=$3 AND version=$4",
                [json, nextVersion, user.id, row.version]);
            if (!updated.rowCount) return sendJSON(res, 409, { error: "conflict", version: row.version });
        } else {
            await query("INSERT INTO business_data(user_id,json,version,updated_at) VALUES($1,$2::jsonb,$3,NOW())",
                [user.id, json, nextVersion]);
        }
        return sendJSON(res, 200, { version: nextVersion });
    }
    if (pathname === "/api/assistant" && method === "POST") {
        const user = await requireUser(req);
        if (user.role === "admin") throw httpError(403, "Admin accounts have no business data.");
        if (subscriptionOf(user).status === "expired") throw httpError(402, "Your subscription has expired.");
        if (PLANS[user.plan] && PLANS[user.plan].ai === false) throw httpError(403, "The AI Assistant is included in the Business and Pro plans.");
        if (!aiReady()) throw httpError(503, "The AI service is not set up on the server.");
        if (rateLimited("ai:" + user.id, 30, 600000)) throw httpError(429, "You are asking too fast. Please wait a few minutes.");
        const body = await readJSON(req, 40000);
        const message = cleanText(body.message, "Message", 1000);
        const context = String(body.context || "").slice(0, 12000);
        const history = (Array.isArray(body.history) ? body.history : []).slice(-6)
            .filter((h) => h && (h.role === "user" || h.role === "assistant") && typeof h.content === "string")
            .map((h) => (h.role === "user" ? "Owner: " : "Assistant: ") + h.content.slice(0, 1000));
        const ai = aiSettings();
        let response;
        try {
            response = await fetch(ai.base + "/v1/messages", {
                method: "POST",
                headers: { "x-api-key": ai.key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
                body: JSON.stringify({ model: ai.model, max_tokens: 700,
                    system: "You are ROE AI, a friendly business assistant for a small business in India. Answer using ONLY the business data given. Use rupees. Be concise, do not invent numbers, and reply in the owner's language (English, Hindi or Hinglish).",
                    messages: [{ role: "user", content: "Business data:\n" + context + (history.length ? "\nEarlier chat:\n" + history.join("\n") : "") + "\nQuestion: " + message }] }),
                signal: AbortSignal.timeout(30000)
            });
        } catch (err) { throw httpError(502, "The AI service could not be reached. Please try again."); }
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw httpError(502, "The AI service could not answer right now. Please try again.");
        const answer = (data.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
        return sendJSON(res, 200, { answer: answer || "Sorry, I could not find an answer." });
    }

    if (pathname === "/api/create-order" && method === "POST") {
        const user = await requireUser(req);
        if (user.role === "admin") throw httpError(403, "Admin accounts cannot subscribe.");
        if (!isConfigured()) throw httpError(503, "Payments are not set up yet.");
        if (emailReady() && !user.email_verified) throw httpError(403, "Please verify your email first. Use Resend email.");
        const body = await readJSON(req);
        const plan = PLANS[body.planId];
        if (!plan) throw httpError(400, "Unknown plan");
        let order;
        try {
            order = await razorpayRequest("POST", "/orders", { amount: plan.price * 100, currency: "INR", receipt: "roe_" + Date.now(), notes: { userId: String(user.id), email: user.email, planId: body.planId } });
        } catch (err) {
            if (err.status === 401) { keysValid = false; throw httpError(502, "Razorpay rejected the keys. Please check the server environment variables."); }
            throw httpError(502, "Could not start the payment. Please try again.");
        }
        await query("INSERT INTO orders(order_id,user_id,plan,amount,status,created_at) VALUES($1,$2,$3,$4,'created',$5)", [order.id, user.id, body.planId, plan.price, todayStr()]);
        return sendJSON(res, 200, { orderId: order.id, amount: order.amount, currency: order.currency, keyId: settings().keyId });
    }

    if (pathname === "/api/verify-payment" && method === "POST") {
        const user = await requireUser(req);
        if (!isConfigured()) throw httpError(503, "Payments are not set up yet.");
        const body = await readJSON(req);
        const orderId = String(body.razorpay_order_id || ""), paymentId = String(body.razorpay_payment_id || ""), signature = String(body.razorpay_signature || "");
        if (!orderId || !paymentId || !signature) throw httpError(400, "Missing payment details");
        if (!safeEqual(hmacHex(settings().keySecret, orderId + "|" + paymentId), signature)) throw httpError(400, "Payment signature is not valid");
        const order = (await query("SELECT * FROM orders WHERE order_id=$1", [orderId])).rows[0];
        if (!order || String(order.user_id) !== String(user.id)) throw httpError(404, "Order not found");
        await applyPaidOrder(order, paymentId, "Razorpay");
        const updated = (await query("SELECT * FROM users WHERE id=$1", [user.id])).rows[0];
        return sendJSON(res, 200, Object.assign({ ok: true }, await meResponse(updated)));
    }

    if (pathname === "/api/webhook" && method === "POST") {
        const secret = settings().webhookSecret;
        if (!secret) throw httpError(503, "Webhook secret is not configured");
        const raw = await readBody(req, 100000);
        if (!safeEqual(hmacHex(secret, raw), req.headers["x-razorpay-signature"] || "")) throw httpError(400, "Invalid webhook signature");
        let event; try { event = JSON.parse(raw); } catch (_) { throw httpError(400, "Invalid JSON"); }
        if (event.event === "payment.captured" || event.event === "order.paid") {
            const payment = event.payload && event.payload.payment && event.payload.payment.entity;
            if (payment && payment.order_id && payment.id) {
                const order = (await query("SELECT * FROM orders WHERE order_id=$1", [payment.order_id])).rows[0];
                if (order) await applyPaidOrder(order, payment.id, "Razorpay");
            }
        }
        return sendJSON(res, 200, { ok: true });
    }

        if (pathname === "/api/admin/overview" && method === "GET") {
        await requireAdmin(req);
        const users = (await query("SELECT * FROM users WHERE role<>'admin' ORDER BY id DESC")).rows.map(publicUser);
        const payments = (await query(
            `SELECT p.id,p.plan,p.amount,p.method,p.period_start AS "periodStart",p.period_end AS "periodEnd",
                    p.created_at AS date,u.business
             FROM payments p JOIN users u ON u.id=p.user_id ORDER BY p.created_at DESC,p.id DESC`
        )).rows;
        return sendJSON(res, 200, { users, payments });
    }

    const adminMatch = pathname.match(/^\/api\/admin\/users\/(\d+)(?:\/(extend|plan|suspend|reset-password))?$/);
    if (adminMatch) {
        await requireAdmin(req);
        const id = Number(adminMatch[1]);
        const action = adminMatch[2];
        const target = (await query("SELECT * FROM users WHERE id=$1 AND role<>'admin'", [id])).rows[0];
        if (!target) throw httpError(404, "Account not found.");
        if (!action && method === "DELETE") {
            await archiveAndDeleteUser(target);
            return sendJSON(res, 200, { ok: true });
        }
        if (method === "POST" && action === "extend") {
            const today = todayStr();
            const expiry = target.sub_expires ? String(target.sub_expires).slice(0, 10) : null;
            const base = expiry && expiry > today ? expiry : today;
            const end = addDays(base, PERIOD_DAYS);
            await tx(async (client) => {
                await client.query(
                    `INSERT INTO payments(id,user_id,plan,amount,method,period_start,period_end,created_at)
                     VALUES($1,$2,$3,0,'Admin grant',$4,$5,$6)`,
                    ["GRANT-" + crypto.randomBytes(4).toString("hex").toUpperCase(), id, target.plan, base, end, today]);
                await client.query("UPDATE users SET sub_expires=$1,sub_started=COALESCE(sub_started,$2) WHERE id=$3", [end, today, id]);
            });
            return sendJSON(res, 200, { ok: true });
        }
        if (method === "POST" && action === "plan") {
            const body = await readJSON(req);
            if (body.plan !== "trial" && !PLANS[body.plan]) throw httpError(400, "Unknown plan");
            await query("UPDATE users SET plan=$1 WHERE id=$2", [body.plan, id]);
            return sendJSON(res, 200, { ok: true });
        }
        if (method === "POST" && action === "suspend") {
            const body = await readJSON(req);
            await query("UPDATE users SET suspended=$1 WHERE id=$2", [!!body.suspended, id]);
            if (body.suspended) await query("DELETE FROM sessions WHERE user_id=$1", [id]);
            return sendJSON(res, 200, { ok: true });
        }
        if (method === "POST" && action === "reset-password") {
            const temp = crypto.randomBytes(9).toString("base64url");
            await query("UPDATE users SET password_hash=$1,must_change_password=TRUE WHERE id=$2", [await hashPassword(temp), id]);
            await query("DELETE FROM sessions WHERE user_id=$1", [id]);
            return sendJSON(res, 200, { tempPassword: temp });
        }
    }
    throw httpError(404, "Not found");
}

const LEGAL_ROUTES = { "/terms": "/legal/terms.html", "/privacy": "/legal/privacy.html", "/refund": "/legal/refund.html", "/contact": "/legal/contact.html" };
const MIME = {
    ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8", ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".ico": "image/x-icon"
};
function serveStatic(req, res) {
    let pathname;
    try { pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname); }
    catch (_) { res.writeHead(400); return res.end("Bad request"); }
    if (pathname.includes("\0")) { res.writeHead(400); return res.end("Bad request"); }
    if (LEGAL_ROUTES[pathname]) pathname = LEGAL_ROUTES[pathname];
    if (pathname.endsWith("/")) pathname += "index.html";
    const filePath = path.normalize(path.join(PUBLIC_DIR, pathname));
    if (!filePath.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end("Forbidden"); }
    fs.readFile(filePath, (err, content) => {
        if (err) { res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }); return res.end("Not found"); }
        const ext = path.extname(filePath).toLowerCase();
        const isLegal = pathname.startsWith("/legal/") && ext === ".html";
        const body = isLegal ? Buffer.from(fillLegal(content.toString("utf8")), "utf8") : content;
        res.writeHead(200, {
            "Content-Type": MIME[ext] || "application/octet-stream",
            "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff",
            "X-Frame-Options": "DENY", "Referrer-Policy": "same-origin",
            "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
            "Content-Length": body.length
        });
        res.end(req.method === "HEAD" ? undefined : body);
    });
}
function createServer() {
    return http.createServer(async (req, res) => {
        try {
            const pathname = new URL(req.url, "http://localhost").pathname;
            if (pathname.startsWith("/api/")) {
                const frontend = process.env.FRONTEND_URL || "";
                if (req.headers.origin && frontend && req.headers.origin === frontend) {
                    res.setHeader("Access-Control-Allow-Origin", frontend);
                    res.setHeader("Access-Control-Allow-Credentials", "true");
                    res.setHeader("Vary", "Origin");
                    res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Razorpay-Signature");
                    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
                }
                if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
                if (pathname !== "/api/webhook" && rateLimited("api:" + clientIp(req), 300, 60000)) throw httpError(429, "Too many requests. Please wait a minute.");
                return await handleApi(req, res, pathname);
            }
            if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405); return res.end("Method not allowed"); }
            return serveStatic(req, res);
        } catch (err) {
            const status = err.status || 500;
            if (status === 500) console.error(err);
            if (!res.headersSent) sendJSON(res, status, { error: status === 500 ? "Server error" : err.message });
        }
    });
}
if (require.main === module) {
    (async () => {
        const port = Number(process.env.PORT) || 3000;
        await initDb();
        await ensureAdmin();
        startCleanup();
        createServer().listen(port, () => {
            console.log("ROE AI running on port " + port);
            console.log("PostgreSQL: connected to Neon");
            console.log("Email: " + (emailReady() ? "ready (" + smtpSettings().host + ")" : "not set up"));
            console.log("AI assistant: " + (aiReady() ? "ready (" + aiSettings().model + ")" : "not set up"));
            checkRazorpayKeys();
        });
    })().catch((err) => {
        console.error("Could not start:", err);
        process.exit(1);
    });
}
module.exports = { createServer, initDb };