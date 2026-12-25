"use strict";

/* =====================================================
   ROE AI - script.js
   Frontend demo: data is saved in the browser (localStorage).
   Later, replace the storage functions with a real backend.
   ===================================================== */

/* ---------- Helpers ---------- */
const $ = (id) => document.getElementById(id);


let currentUser = null;
let data = null;


const SECTIONS = {
    dashboard: { title: "Dashboard", sub: "Overview of your business." },
    ai: { title: "AI Assistant", sub: "Ask questions about your business." },
    customers: { title: "Customer Management", sub: "Manage your customers." },
    sales: { title: "Sales & Orders", sub: "Track sales and customer orders." },
    employees: { title: "Employee & HR", sub: "Manage your team, attendance and leave." },
    finance: { title: "Finance & Expenses", sub: "Track income, expenses and profit." },
    purchases: { title: "Purchases & Suppliers", sub: "Record stock you buy and what you owe." },
    billing: { title: "Billing & Invoices", sub: "Create invoices and track payments." },
    inventory: { title: "Inventory", sub: "Manage products and stock levels." },
    reports: { title: "Reports", sub: "Business summary and exports." },
    subscription: { title: "Subscription", sub: "Your plan, usage and payment history." },
    settings: { title: "Settings", sub: "Profile and workspace settings." },

    about: { title: "About ROE AI", sub: "Learn about our platform." },
    terms: { title: "Terms & Conditions", sub: "Read our service terms." },
    privacy: { title: "Privacy Policy", sub: "How we protect your information." },
    refund: { title: "Refund Policy", sub: "Refunds and cancellations." },
    contact: { title: "Contact Us", sub: "Get in touch with our team." }
};

function esc(value) {
    return String(value ?? "").replace(/[&<>"']/g, (c) => ({
        "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[c]));
}

function uid() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

function toDateStr(d) {
    return d.getFullYear() + "-" +
        String(d.getMonth() + 1).padStart(2, "0") + "-" +
        String(d.getDate()).padStart(2, "0");
}

function todayStr() {
    return toDateStr(new Date());
}

function money(value) {
    const n = Number(value) || 0;
    return "₹" + n.toLocaleString("en-IN", {
        minimumFractionDigits: Number.isInteger(n) ? 0 : 2,
        maximumFractionDigits: 2
    });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function round2(n) {
    return Math.round(n * 100) / 100;
}

function setText(id, text) {
    const el = $(id);
    if (el) el.textContent = text;
}

function toggle(id, show) {
    const el = $(id);
    if (el) el.classList.toggle("hidden", !show);
}

/* ---------- Data layer (stored on the server) ---------- */
function defaultData() {
    return {
        customers: [],
        orders: [],
        employees: [],
        attendance: {},
        leaves: [],
        finance: [],
        products: [],
        invoices: [],
        suppliers: [],
        purchases: [],
        settings: {},
        counters: { order: 0, invoice: 0, purchase: 0 }
    };
}

function normalizeData(raw) {
    const merged = Object.assign(defaultData(), raw || {});
    merged.counters = Object.assign({ order: 0, invoice: 0, purchase: 0 }, (raw && raw.counters) || {});
    merged.settings = Object.assign({ gstin: "", address: "", phone: "", state: "", payment: "" }, (raw && raw.settings) || {});
    return merged;
}

class ApiError extends Error {
    constructor(message, status, body) {
        super(message);
        this.status = status;
        this.body = body || {};
    }
}

async function api(method, url, body) {
    let res;
    try {
        res = await fetch(url, {
            method,
            headers: { "Content-Type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
    } catch (err) {
        throw new ApiError("Cannot reach the server. Check your internet connection.", 0);
    }

    let json = {};
    try { json = await res.json(); } catch (err) { /* empty body */ }

    if (!res.ok) throw new ApiError(json.error || "Request failed (" + res.status + ")", res.status, json);
    return json;
}

let dataVersion = 0;
let saveTimer = null;
let saving = false;
let dirty = false;

function setSyncState(state) {
    const el = $("syncStatus");
    if (!el) return;
    el.dataset.state = state;
    el.textContent = {
        saved: "✓ Saved",
        saving: "Saving...",
        offline: "Offline, will retry",
        error: "Not saved"
    }[state] || "";
}

// Every change in the app calls saveData(). It sends the data to the server after a short pause.
function saveData() {
    if (!currentUser || !data) return;
    dirty = true;
    setSyncState("saving");
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flushSave, 500);
}

async function flushSave() {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (!dirty || !data || !currentUser) return;
    if (saving) { saveTimer = setTimeout(flushSave, 300); return; }

    saving = true;
    dirty = false;

    try {
        const result = await api("PUT", "/api/data", { data, version: dataVersion });
        dataVersion = result.version;
        setSyncState(dirty ? "saving" : "saved");
    } catch (err) {
        if (err.status === 409) {
            dirty = false;
            await reloadData("This data was changed on another device. The latest version is now loaded. Please repeat your last change if it is missing.");
        } else if (err.status === 422) {
            dirty = false;
            await reloadData(err.message);
        } else if (err.status === 402) {
            dirty = false;
            setSyncState("error");
            await refreshMe();
            alert(err.message);
            openSection("subscription");
        } else if (err.status === 401) {
            handleSessionExpired();
        } else {
            dirty = true;
            setSyncState("offline");
            saveTimer = setTimeout(flushSave, 5000);
        }
    } finally {
        saving = false;
    }
}

async function saveNow() {
    for (let i = 0; i < 60; i++) {
        if (!dirty && !saving) return;
        if (dirty && !saving) await flushSave();
        else await sleep(100);
    }
}

async function reloadData(message) {
    try {
        const res = await api("GET", "/api/data");
        data = normalizeData(res.data);
        dataVersion = res.version;
        setSyncState("saved");
        renderAll();
    } catch (err) {
        setSyncState("offline");
    }
    if (message) alert(message);
}

async function refreshMe() {
    try {
        const res = await api("GET", "/api/me");
        currentUser = res.user;
    } catch (err) {
        if (err.status === 401) handleSessionExpired();
    }
}

// When you come back to the tab (or open the app on another device), pick up newer data.
async function syncFromServer() {
    if (!currentUser || currentUser.role === "admin" || dirty || saving) return;
    try {
        const me = await api("GET", "/api/me");
        currentUser = me.user;
        const res = await api("GET", "/api/data");
        if (res.version !== dataVersion && !dirty) {
            data = normalizeData(res.data);
            dataVersion = res.version;
        }
        setSyncState("saved");
        renderAll();
    } catch (err) {
        if (err.status === 401) handleSessionExpired();
    }
}

/* =====================================================
   AUTHENTICATION
   ===================================================== */
const VIEWS = ["landingPage", "loginPage", "signupPage", "forgotPage", "resetPage", "dashboardPage", "adminPage"];

function showView(id) {
    VIEWS.forEach((v) => toggle(v, v === id));
    window.scrollTo(0, 0);
}

function showLanding() { showView("landingPage"); }
function showLogin() { showView("loginPage"); }
function showSignup() { showView("signupPage"); }

function setMessage(id, text, success) {
    const el = $(id);
    if (!el) return;
    el.textContent = text;
    el.classList.toggle("success", !!success);
}

async function handleSignup(event) {
    event.preventDefault();
    const button = event.target.querySelector("button[type=submit]");

    const name = $("signupName").value.trim();
    const business = $("businessName").value.trim();
    const email = $("signupEmail").value.trim().toLowerCase();
    const password = $("signupPassword").value;

    if (!name || !business) return setMessage("signupMessage", "Enter your name and business name.");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return setMessage("signupMessage", "Enter a valid email address.");
    if (password.length < 8) return setMessage("signupMessage", "Password must be at least 8 characters.");
    if (!$("signupTerms").checked) return setMessage("signupMessage", "Please accept the Terms and the Privacy Policy.");

    button.disabled = true;
    try {
        const res = await api("POST", "/api/auth/signup", { name, business, email, password, acceptTerms: true });
        $("signupForm").reset();
        setMessage("signupMessage", "");
        await startSession(res.user);
    } catch (err) {
        setMessage("signupMessage", err.message);
    } finally {
        button.disabled = false;
    }
}

async function handleLogin(event) {
    event.preventDefault();
    const button = event.target.querySelector("button[type=submit]");

    const email = $("loginEmail").value.trim().toLowerCase();
    const password = $("loginPassword").value;
    if (!email || !password) return setMessage("loginMessage", "Enter your email and password.");

    button.disabled = true;
    try {
        const res = await api("POST", "/api/auth/login", { email, password });
        $("loginForm").reset();
        setMessage("loginMessage", "");
        await startSession(res.user);
    } catch (err) {
        setMessage("loginMessage", err.message);
    } finally {
        button.disabled = false;
    }
}

let resetToken = "";

function showForgot() {
    setMessage("forgotMessage", "");
    showView("forgotPage");
}

async function handleForgot(event) {
    event.preventDefault();
    const button = event.target.querySelector("button[type=submit]");
    const email = $("forgotEmail").value.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return setMessage("forgotMessage", "Enter a valid email address.");

    button.disabled = true;
    try {
        const res = await api("POST", "/api/auth/forgot", { email });
        setMessage("forgotMessage", res.emailReady
            ? "If this email is registered, a reset link has been sent. Please check your inbox and spam folder."
            : "Email sending is not set up on this server yet. Please ask the administrator to reset your password.", true);
    } catch (err) {
        setMessage("forgotMessage", err.message);
    } finally {
        button.disabled = false;
    }
}

// The reset link looks like  https://your-site/#reset=TOKEN
function checkResetHash() {
    const match = location.hash.match(/^#reset=([A-Za-z0-9_-]+)$/);
    if (!match) return false;
    resetToken = match[1];
    showView("resetPage");
    return true;
}

async function handleReset(event) {
    event.preventDefault();
    const button = event.target.querySelector("button[type=submit]");
    const password = $("resetPassword").value;

    if (password.length < 8) return setMessage("resetMessage", "Password must be at least 8 characters.");
    if (password !== $("resetConfirm").value) return setMessage("resetMessage", "The two passwords do not match.");

    button.disabled = true;
    try {
        await api("POST", "/api/auth/reset", { token: resetToken, password });
        $("resetForm").reset();
        resetToken = "";
        history.replaceState(null, "", location.pathname);
        setMessage("resetMessage", "Password changed. Taking you to log in...", true);
        setTimeout(() => {
            setMessage("resetMessage", "");
            showLogin();
            setMessage("loginMessage", "Password changed. Please log in with your new password.", true);
        }, 1500);
    } catch (err) {
        setMessage("resetMessage", err.message);
    } finally {
        button.disabled = false;
    }
}

async function startSession(user) {
    currentUser = user;

    if (user.role === "admin") {
        data = null;
        return startAdmin();
    }

    try {
        const res = await api("GET", "/api/data");
        data = normalizeData(res.data);
        dataVersion = res.version;
    } catch (err) {
        resetSessionState();
        showLogin();
        return setMessage("loginMessage", err.message);
    }

    dirty = false;
    setSyncState("saved");
    showView("dashboardPage");

    updateProfile();
    resetForms();
    $("reportMonth").value = todayStr().slice(0, 7);
    $("chatBox").innerHTML = "";
    chatHistory = [];
    addChatMessage(
        "Hi " + currentUser.name.split(" ")[0] + "! I'm your ROE AI assistant. Ask me about sales, customers, employees or profit.",
        "bot"
    );
    openSection(currentUser.mustChangePassword ? "settings" : "dashboard");
}

function resetSessionState() {
    clearTimeout(saveTimer);
    saveTimer = null;
    dirty = false;
    saving = false;
    currentUser = null;
    data = null;
    dataVersion = 0;
    adminCache = { users: [], payments: [] };
}

function handleSessionExpired() {
    resetSessionState();
    showLogin();
    setMessage("loginMessage", "Your session ended. Please log in again.");
}

async function logout() {
    try { await saveNow(); } catch (err) { /* ignore */ }
    try { await api("POST", "/api/auth/logout", {}); } catch (err) { /* ignore */ }
    resetSessionState();
    showLanding();
}

async function restoreSession() {
    try {
        const res = await api("GET", "/api/me");
        await startSession(res.user);
    } catch (err) {
        showLanding();
    }
}

function updateProfile() {
    setText("userName", currentUser.name);
    setText("userBusiness", currentUser.business);
    setText("userAvatar", currentUser.name.charAt(0).toUpperCase() || "R");
}

function resetForms() {
    closeCustomerForm();
    closeOrderForm();
    closeEmployeeForm();
    closeProductForm();
    closeInvoiceForm();
    closePurchaseForm();
    closeSupplierForm();
    $("financeForm").reset();
    $("financeDate").value = todayStr();
    $("leaveForm").reset();
    $("leaveDate").value = todayStr();
}

/* =====================================================
   SUBSCRIPTION PLANS
   (Demo only: payments are simulated, nothing is charged.
   Real billing needs a payment gateway and a backend.)
   ===================================================== */
const TRIAL_DAYS = 14;
const PERIOD_DAYS = 30;

const PLANS = {
    starter: {
        id: "starter", name: "Starter", price: 199,
        customers: 200, employees: 100, ai: false, popular: false,
        extra: ["Sales, billing and inventory", "Monthly reports and PDF downloads"]
    },
    business: {
        id: "business", name: "Business", price: 999,
        customers: 2000, employees: 50, ai: true, popular: true,
        extra: ["Everything in Starter", "AI Assistant"]
    },
    pro: {
        id: "pro", name: "Pro", price: 1999,
        customers: null, employees: null, ai: true, popular: false,
        extra: ["Everything in Business", "Priority support"]
    }
};

function featuresOf(plan) {
    return [
        plan.customers === null ? "Unlimited customers" : "Up to " + plan.customers + " customers",
        plan.employees === null ? "Unlimited employees" : "Up to " + plan.employees + " employees"
    ].concat(plan.extra);
}

const TRIAL_PLAN = { id: "trial", name: "Free trial", price: 0, customers: 2000, employees: 50, ai: true };

function addDays(dateStr, days) {
    const d = new Date(dateStr + "T00:00:00");
    d.setDate(d.getDate() + days);
    return toDateStr(d);
}

function daysBetween(fromStr, toStr) {
    return Math.round((new Date(toStr + "T00:00:00") - new Date(fromStr + "T00:00:00")) / 86400000);
}

function formatDate(dateStr) {
    if (!dateStr) return "-";
    return new Date(dateStr + "T00:00:00").toLocaleDateString("en-IN", {
        day: "numeric", month: "short", year: "numeric"
    });
}

function planOf(user) {
    return (user.subscription && PLANS[user.subscription.plan]) || TRIAL_PLAN;
}

function planName(id) {
    return id === "trial" ? TRIAL_PLAN.name : (PLANS[id] ? PLANS[id].name : id);
}

function getSubStatus(user) {
    const sub = user.subscription;
    if (!sub) return { key: "expired", label: "Expired", daysLeft: 0 };

    const daysLeft = daysBetween(todayStr(), sub.expiresAt);
    if (daysLeft < 0) return { key: "expired", label: "Expired", daysLeft: 0 };
    if (sub.plan === "trial") return { key: "trial", label: "Free trial", daysLeft };
    return { key: "active", label: "Active", daysLeft };
}

function limitReached(kind) {
    const limit = planOf(currentUser)[kind];
    return limit !== null && data[kind].length >= limit;
}

function limitMessage(kind) {
    const plan = planOf(currentUser);
    return "Your " + plan.name + " plan allows up to " + plan[kind] + " " + kind +
        ". Upgrade your plan in Subscription to add more.";
}

function planCardHTML(plan, mode) {
    const status = (mode === "app" && currentUser) ? getSubStatus(currentUser) : null;
    const isCurrent = !!status && status.key === "active" && currentUser.subscription.plan === plan.id;

    const button = mode === "landing"
        ? '<button type="button" class="primary-btn" data-signup>Start free trial</button>'
        : `<button type="button" class="${plan.popular ? "primary-btn" : "cancel-btn"}" data-action="select-plan" data-plan="${plan.id}">` +
          (isCurrent ? "Renew plan" : "Choose " + plan.name) + "</button>";

    return `
    <div class="plan-card${plan.popular ? " popular" : ""}">
        ${plan.popular ? '<span class="plan-flag">Most popular</span>' : ""}
        <h3>${esc(plan.name)}</h3>
        <p class="plan-price">${money(plan.price)}<small>/month</small></p>
        <ul>${featuresOf(plan).map((f) => `<li>${esc(f)}</li>`).join("")}</ul>
        ${button}
    </div>`;
}

function renderLandingPlans() {
    $("landingPlans").innerHTML = Object.values(PLANS).map((p) => planCardHTML(p, "landing")).join("");
}

let pendingPlanId = null;

function nextPeriod(planId) {
    const sub = currentUser.subscription;
    const status = getSubStatus(currentUser);
    const renewing = status.key === "active" && sub.plan === planId;
    const start = renewing ? sub.expiresAt : todayStr();
    return { start, end: addDays(start, PERIOD_DAYS), renewing };
}

function openCheckout(planId) {
    const plan = PLANS[planId];
    if (!plan) return;

    if (plan.customers !== null && data.customers.length > plan.customers) {
        return alert("You have " + data.customers.length + " customers, but the " + plan.name +
            " plan allows " + plan.customers + ". Remove some customers or pick a bigger plan.");
    }
    if (plan.employees !== null && data.employees.length > plan.employees) {
        return alert("You have " + data.employees.length + " employees, but the " + plan.name +
            " plan allows " + plan.employees + ". Remove some employees or pick a bigger plan.");
    }

    pendingPlanId = planId;
    const period = nextPeriod(planId);

    setText("checkoutPlan", plan.name + (period.renewing ? " (renewal)" : ""));
    setText("checkoutAmount", money(plan.price));
    setText("checkoutPeriod", formatDate(period.start) + " to " + formatDate(period.end));

    toggle("checkoutBox", true);
    updateCheckoutMode();
    loadConfig().then(updateCheckoutMode);
    updateCheckoutMode();
    $("checkoutBox").scrollIntoView({ behavior: "smooth", block: "center" });
}

function closeCheckout() {
    pendingPlanId = null;
    toggle("checkoutBox", false);
}

/* ---------- Razorpay payments ----------
   The server creates the order and checks the payment signature.
   The subscription itself is saved on the server, so it cannot be edited in the browser. */
let paymentConfig = null;

async function loadConfig() {
    try {
        const cfg = await api("GET", "/api/config");
        paymentConfig = cfg;

        Object.keys(cfg.plans || {}).forEach((id) => {
            if (!PLANS[id]) return;
            PLANS[id].price = cfg.plans[id].price;
            PLANS[id].customers = cfg.plans[id].customers;
            PLANS[id].employees = cfg.plans[id].employees;
        });
        clearTimeout(serverRetryTimer);
        if (cfg.trialLimits) {
            TRIAL_PLAN.customers = cfg.trialLimits.customers;
            TRIAL_PLAN.employees = cfg.trialLimits.employees;
        }
        toggle("serverWarning", false);
    } catch (err) {
        paymentConfig = null;
        showServerWarning();
    }
}

let serverRetryTimer = null;

function showServerWarning() {
    const openedAsFile = location.protocol === "file:";
    setText("serverWarningText", openedAsFile
        ? "You opened the page as a file. In the terminal run: node server.js  then open http://localhost:3000 in your browser."
        : "Cannot reach the ROE AI server. Make sure the terminal running \"node server.js\" is still open. This page reconnects by itself.");
    toggle("serverWarning", true);

    clearTimeout(serverRetryTimer);
    if (!openedAsFile) serverRetryTimer = setTimeout(loadConfig, 4000);
}

function loadRazorpayScript() {
    if (window.Razorpay) return Promise.resolve(true);

    return new Promise((resolve) => {
        const script = document.createElement("script");
        script.src = "https://checkout.razorpay.com/v1/checkout.js";
        script.onload = () => resolve(true);
        script.onerror = () => resolve(false);
        document.head.appendChild(script);
    });
}

function updateCheckoutMode() {
    const cfg = paymentConfig;
    let note;
    let ready = false;

    if (!cfg) {
        note = "The payment server cannot be reached. Please try again later.";
    } else if (!cfg.configured) {
        note = "Online payments are not set up yet. The owner must add the Razorpay keys on the server.";
    } else if (cfg.keysRejected) {
        note = "Razorpay rejected the keys saved on the server. The owner must check Key Id and Key Secret in the .env file.";
    } else {
        note = "You will pay securely on Razorpay (UPI, cards, net banking, wallets).";
        ready = true;
    }

    setText("checkoutNote", note);
    setText("confirmPaymentBtn", "Pay with Razorpay");
    $("confirmPaymentBtn").disabled = !ready;
}

async function confirmPayment() {
    const plan = PLANS[pendingPlanId];
    if (!plan) return;

    const button = $("confirmPaymentBtn");
    button.disabled = true;

    try {
        if (!(await loadRazorpayScript())) {
            throw new Error("Could not load Razorpay. Check your internet connection and try again.");
        }

        const order = await api("POST", "/api/create-order", { planId: plan.id });

        const checkout = new window.Razorpay({
            key: order.keyId,
            amount: order.amount,
            currency: order.currency,
            name: "ROE AI",
            description: plan.name + " plan, 1 month",
            order_id: order.orderId,
            prefill: { name: currentUser.name, email: currentUser.email },
            theme: { color: "#0d8f7f" },
            handler: async (response) => {
                await finishRazorpayPayment(response, plan);
                button.disabled = false;
            },
            modal: { ondismiss: () => { button.disabled = false; } }
        });

        checkout.on("payment.failed", (response) => {
            button.disabled = false;
            alert("Payment failed: " + ((response.error && response.error.description) || "please try again."));
        });

        checkout.open();
    } catch (err) {
        button.disabled = false;
        if (err.status === 401) return handleSessionExpired();
        if (err.status === 502) loadConfig().then(updateCheckoutMode);
        alert(err.message);
    }
}

async function finishRazorpayPayment(response, plan) {
    const payload = {
        razorpay_order_id: response.razorpay_order_id,
        razorpay_payment_id: response.razorpay_payment_id,
        razorpay_signature: response.razorpay_signature
    };

    let lastError = null;
    for (let attempt = 0; attempt < 4; attempt++) {
        try {
            const res = await api("POST", "/api/verify-payment", payload);
            currentUser = res.user;
            closeCheckout();
            renderAll();
            alert("Payment successful. Your " + plan.name + " plan is active until " +
                formatDate(currentUser.subscription.expiresAt) + ".");
            return;
        } catch (err) {
            lastError = err;
            if (err.status && err.status < 500) break; // the server said no, retrying will not help
            await sleep(1500);
        }
    }

    alert("Your payment went through at Razorpay, but we could not confirm it yet: " + lastError.message +
        "\nPlease keep this Payment ID and contact support: " + response.razorpay_payment_id);
}

function renderSubscription() {
    const status = getSubStatus(currentUser);
    const plan = planOf(currentUser);
    const sub = currentUser.subscription || { expiresAt: "" };

    setText("subPlanName", plan.name);
    setText("subStatus", status.label);
    setText("subExpires", formatDate(sub.expiresAt));
    setText("subDaysLeft", status.daysLeft);

    setText("usageCustomers", data.customers.length + " / " + (plan.customers === null ? "Unlimited" : plan.customers));
    setText("usageEmployees", data.employees.length + " / " + (plan.employees === null ? "Unlimited" : plan.employees));
    setText("usageAi", plan.ai ? "Included" : "Not in this plan");

    $("planCards").innerHTML = Object.values(PLANS).map((p) => planCardHTML(p, "app")).join("");

    const payments = currentUser.payments || [];
    $("paymentTableBody").innerHTML = payments.map((p) => `
        <tr>
            <td>${esc(p.id)}</td>
            <td>${esc(formatDate(p.date))}</td>
            <td>${esc(planName(p.plan))}</td>
            <td>${esc(formatDate(p.periodStart))} to ${esc(formatDate(p.periodEnd))}</td>
            <td>${money(p.amount)}</td>
            <td>${esc(p.method)}</td>
        </tr>`).join("");
    toggle("paymentEmptyMessage", payments.length === 0);
}

function renderBanner() {
    const status = getSubStatus(currentUser);
    const banner = $("subBanner");
    let text = "";
    let danger = false;
    let target = "subscription";
    let label = "View plans";
    let action = "";

    if (currentUser.mustChangePassword) {
        text = "Please change your temporary password now.";
        danger = true;
        target = "settings";
        label = "Open settings";
    } else if (currentUser.emailVerified === false) {
        text = "Please verify your email address. We sent a link to " + currentUser.email + ".";
        label = "Resend email";
        action = "resend";
    } else if (status.key === "expired") {
        text = "Your subscription has expired. Choose a plan to keep using ROE AI. Your data is safe.";
        danger = true;
    } else if (status.daysLeft <= 7) {
        const days = status.daysLeft === 1 ? "1 day" : status.daysLeft + " days";
        text = status.key === "trial"
            ? "Your free trial ends in " + days + ". Choose a plan to continue."
            : "Your " + planOf(currentUser).name + " plan ends in " + days + ". Renew to avoid interruption.";
    }

    banner.classList.toggle("hidden", !text);
    banner.classList.toggle("danger", danger);
    setText("subBannerText", text);
    setText("subBannerBtn", label);
    $("subBannerBtn").dataset.target = target;
    $("subBannerBtn").dataset.action = action;
}

async function resendVerification() {
    try {
        await api("POST", "/api/me/resend-verification", {});
        alert("Verification email sent to " + currentUser.email + ". Please check your inbox and spam folder.");
    } catch (err) {
        alert(err.message);
    }
}

// Verification link looks like  https://your-site/#verify=TOKEN
async function checkVerifyHash() {
    const match = location.hash.match(/^#verify=([A-Za-z0-9_-]+)$/);
    if (!match) return;

    history.replaceState(null, "", location.pathname);
    try {
        await api("POST", "/api/auth/verify", { token: match[1] });
        alert("Your email is verified. Thank you!");
    } catch (err) {
        alert(err.message);
    }
}

/* =====================================================
   ADMIN PANEL (all data comes from the server)
   ===================================================== */
let adminCache = { users: [], payments: [] };

function adminStatusOf(user) {
    return user.suspended ? { key: "suspended", label: "Suspended" } : getSubStatus(user);
}

function startAdmin() {
    showView("adminPage");
    setText("adminEmail", currentUser.email);
    loadAdmin();
}

async function loadAdmin() {
    try {
        adminCache = await api("GET", "/api/admin/overview");
        renderAdmin();
    } catch (err) {
        if (err.status === 401) return handleSessionExpired();
        alert(err.message);
    }
}

function renderAdmin() {
    if (!currentUser || currentUser.role !== "admin") return;

    const accounts = adminCache.users;
    const payments = adminCache.payments;
    const month = todayStr().slice(0, 7);

    const statusOf = (u) => adminStatusOf(u).key;
    const sum = (list) => round2(list.reduce((t, p) => t + p.amount, 0));

    setText("adminTotalUsers", accounts.length);
    setText("adminPaidUsers", accounts.filter((u) => statusOf(u) === "active").length);
    setText("adminTrialUsers", accounts.filter((u) => statusOf(u) === "trial").length);
    setText("adminExpiredUsers", accounts.filter((u) => statusOf(u) === "expired").length);
    setText("adminMonthRevenue", money(sum(payments.filter((p) => p.date.startsWith(month)))));
    setText("adminTotalRevenue", money(sum(payments)));

    toggle("adminPwWarning", !!currentUser.mustChangePassword);

    const query = $("adminSearch").value.trim().toLowerCase();
    const filter = $("adminFilter").value.toLowerCase();

    const list = accounts.filter((u) => {
        const matchesText = !query ||
            u.name.toLowerCase().includes(query) ||
            u.business.toLowerCase().includes(query) ||
            u.email.toLowerCase().includes(query);
        const matchesStatus = filter === "all" || statusOf(u) === filter;
        return matchesText && matchesStatus;
    });

    const planOptions = (selected) => ["trial"].concat(Object.keys(PLANS)).map((id) =>
        `<option value="${id}"${id === selected ? " selected" : ""}>${esc(planName(id))}</option>`).join("");

    $("adminUserTable").innerHTML = list.map((u) => {
        const st = adminStatusOf(u);
        return `
        <tr>
            <td><strong>${esc(u.business)}</strong><small>${esc(u.name)}</small></td>
            <td>${esc(u.email)}</td>
            <td>${esc(formatDate(u.createdAt))}</td>
            <td><select data-admin-plan data-id="${u.id}" aria-label="Plan for ${esc(u.business)}">${planOptions(u.subscription.plan)}</select></td>
            <td><span class="badge ${st.key}">${esc(st.label)}</span></td>
            <td>${esc(formatDate(u.subscription.expiresAt))}</td>
            <td>
                <button type="button" class="small-btn good" data-admin-action="extend" data-id="${u.id}">+30 days</button>
                <button type="button" class="small-btn" data-admin-action="suspend" data-id="${u.id}">${u.suspended ? "Activate" : "Suspend"}</button>
                <button type="button" class="small-btn" data-admin-action="reset" data-id="${u.id}">Reset password</button>
                <button type="button" class="small-btn danger" data-admin-action="delete" data-id="${u.id}">Delete</button>
            </td>
        </tr>`;
    }).join("");
    toggle("adminUserEmpty", list.length === 0);

    $("adminPaymentTable").innerHTML = payments.map((p) => `
        <tr>
            <td>${esc(formatDate(p.date))}</td>
            <td>${esc(p.business)}</td>
            <td>${esc(planName(p.plan))}</td>
            <td>${money(p.amount)}</td>
            <td>${esc(p.method)}</td>
            <td>${esc(formatDate(p.periodStart))} to ${esc(formatDate(p.periodEnd))}</td>
            <td>${esc(p.id)}</td>
        </tr>`).join("");
    toggle("adminPaymentEmpty", payments.length === 0);
}

async function adminCall(method, path, body) {
    try {
        const result = await api(method, path, body === undefined ? {} : body);
        await loadAdmin();
        return result;
    } catch (err) {
        if (err.status === 401) return handleSessionExpired();
        alert(err.message);
        return null;
    }
}

async function adminAction(action, id) {
    const account = adminCache.users.find((u) => String(u.id) === String(id));
    if (!account) return;

    if (action === "extend") {
        await adminCall("POST", "/api/admin/users/" + id + "/extend");
    } else if (action === "suspend") {
        await adminCall("POST", "/api/admin/users/" + id + "/suspend", { suspended: !account.suspended });
    } else if (action === "reset") {
        if (!confirm('Reset the password for "' + account.business + '"? They will be logged out everywhere.')) return;
        const result = await adminCall("POST", "/api/admin/users/" + id + "/reset-password");
        if (result) {
            alert("Temporary password for " + account.email + ":\n\n" + result.tempPassword +
                "\n\nShare it privately. They must change it after logging in. It is shown only once.");
        }
    } else if (action === "delete") {
        if (!confirm('Permanently delete "' + account.business + '" (' + account.email + ') and all of its data?')) return;
        await adminCall("DELETE", "/api/admin/users/" + id);
    }
}

async function handleAdminPassword(event) {
    event.preventDefault();

    const current = $("adminCurrentPw").value;
    const next = $("adminNewPw").value;
    const confirmation = $("adminConfirmPw").value;

    if (next !== confirmation) return setMessage("adminPwMessage", "New passwords do not match.");

    try {
        const res = await api("POST", "/api/me/password", { current, next });
        currentUser = res.user;
        $("adminPwForm").reset();
        setMessage("adminPwMessage", "Password updated.", true);
        renderAdmin();
    } catch (err) {
        setMessage("adminPwMessage", err.message);
    }
}

/* =====================================================
   NAVIGATION
   ===================================================== */
function openSection(name) {
    $("dashboardPage").classList.remove("nav-open");

    if (currentUser && currentUser.role !== "admin") {
        if (getSubStatus(currentUser).key === "expired" && name !== "subscription" && name !== "settings") {
            name = "subscription";
        } else if (name === "ai" && !planOf(currentUser).ai) {
            alert("The AI Assistant is included in the Business and Pro plans. Upgrade your plan to use it.");
            name = "subscription";
        }
    }

    const info = SECTIONS[name] || SECTIONS.dashboard;

    document.querySelectorAll(".content-section").forEach((s) => s.classList.add("hidden"));

    const target = $(name + "Section");
    if (target && !info.placeholder) {
        target.classList.remove("hidden");
    } else {
        setText("sectionHeading", info.title);
        setText("sectionDescription", "This module is under development.");
        $("otherSection").classList.remove("hidden");
    }

    document.querySelectorAll("#sideNav a").forEach((a) => {
        a.classList.toggle("active", a.dataset.section === name);
    });

    setText("pageTitle", info.title);
    setText("pageSubtitle", info.sub);

    renderAll();
    window.scrollTo(0, 0);
}

function renderAll() {
    if (!data) return;
    renderDashboard();
    renderCustomers();
    renderOrders();
    renderEmployees();
    renderAttendance();
    renderLeaves();
    renderFinance();
    renderInventory();
    renderBilling();
    renderPurchases();
    renderSuppliers();
    renderSubscription();
    renderBanner();
    renderReports();
    renderSettings();
}

/* =====================================================
   DASHBOARD
   ===================================================== */
function paidTotal() {
    return round2(data.orders
        .filter((o) => o.status === "Paid")
        .reduce((sum, o) => sum + o.total, 0));
}

function renderDashboard() {
    setText("dashRevenue", money(round2(paidTotal() + invoicePaidTotal())));
    setText("dashboardCustomerCount", data.customers.length);
    setText("dashEmployees", data.employees.length);
    setText("dashOrders", data.orders.length);
    setText("dashUnpaid", data.invoices.filter((i) => i.status === "Unpaid").length);
    setText("dashLowStock", data.products.filter((p) => p.stock <= p.reorder).length);

    const recent = data.orders.slice(0, 5);
    $("dashRecentOrders").innerHTML = recent.map((o) => `
        <tr>
            <td>${esc(o.id)}</td>
            <td>${esc(o.customerName)}</td>
            <td>${esc(o.product)}</td>
            <td>${money(o.total)}</td>
            <td><span class="badge ${o.status.toLowerCase()}">${esc(o.status)}</span></td>
        </tr>`).join("");
    toggle("dashEmpty", recent.length === 0);
    renderTrendChart("dashTrendChart", todayStr().slice(0, 7), 6);
}

/* =====================================================
   CUSTOMERS
   ===================================================== */
function openCustomerForm(customer) {
    $("customerForm").reset();
    $("customerId").value = "";
    setText("formTitle", "Add new customer");

    if (customer) {
        setText("formTitle", "Edit customer");
        $("customerId").value = customer.id;
        $("customerName").value = customer.name;
        $("customerEmail").value = customer.email;
        $("customerPhone").value = customer.phone;
        $("customerCompany").value = customer.company || "";
        $("customerType").value = customer.type;
        $("customerStatus").value = customer.status;
        $("customerAddress").value = customer.address || "";
        $("customerGstin").value = customer.gstin || "";
        $("customerState").value = customer.state || "";
    }

    toggle("customerFormBox", true);
    $("customerName").focus();
}

function closeCustomerForm() {
    toggle("customerFormBox", false);
    $("customerForm").reset();
    $("customerId").value = "";
}

function saveCustomer(event) {
    event.preventDefault();

    const id = $("customerId").value;
    const name = $("customerName").value.trim();
    const email = $("customerEmail").value.trim().toLowerCase();
    const phone = $("customerPhone").value.trim();

    if (!name) return alert("Enter the customer name.");
    if (!id && limitReached("customers")) return alert(limitMessage("customers"));
    const customerGstin = $("customerGstin").value.trim().toUpperCase();
    if (customerGstin && !isValidGstin(customerGstin)) return alert("That GSTIN does not look right. It has 15 characters, for example 27ABCDE1234F1Z5.");
    if (!/^[0-9+\-\s()]{7,15}$/.test(phone)) return alert("Enter a valid phone number (7 to 15 digits).");

    const duplicate = data.customers.some((c) => c.email === email && c.id !== id);
    if (duplicate) return alert("A customer with this email already exists.");

    const record = {
        name,
        email,
        phone,
        company: $("customerCompany").value.trim(),
        type: $("customerType").value,
        status: $("customerStatus").value,
        address: $("customerAddress").value.trim(),
        gstin: customerGstin,
        state: $("customerState").value
    };

    if (id) {
        const existing = data.customers.find((c) => c.id === id);
        if (existing) {
            Object.assign(existing, record);
            data.orders.forEach((o) => { if (o.customerId === id) o.customerName = name; });
        }
    } else {
        data.customers.unshift(Object.assign({ id: uid(), createdAt: todayStr() }, record));
    }

    saveData();
    closeCustomerForm();
    renderAll();
}

function deleteCustomer(id) {
    const customer = data.customers.find((c) => c.id === id);
    if (!customer) return;
    if (!confirm('Delete customer "' + customer.name + '"? Their past orders will stay in Sales.')) return;

    data.customers = data.customers.filter((c) => c.id !== id);
    saveData();
    renderAll();
}

function renderCustomers() {
    const query = $("customerSearch").value.trim().toLowerCase();
    const filter = $("statusFilter").value;

    const list = data.customers.filter((c) => {
        const matchesText = !query ||
            c.name.toLowerCase().includes(query) ||
            c.email.toLowerCase().includes(query) ||
            c.phone.toLowerCase().includes(query);
        const matchesStatus = filter === "All" || c.status === filter;
        return matchesText && matchesStatus;
    });

    $("customerTableBody").innerHTML = list.map((c) => `
        <tr>
            <td><strong>${esc(c.name)}</strong><small>${esc(c.email)}</small></td>
            <td>${esc(c.phone)}</td>
            <td>${esc(c.company || "-")}</td>
            <td>${esc(c.type)}</td>
            <td><span class="badge ${c.status.toLowerCase()}">${esc(c.status)}</span></td>
            <td>
                <button type="button" class="small-btn" data-action="edit-customer" data-id="${esc(c.id)}">Edit</button>
                <button type="button" class="small-btn danger" data-action="delete-customer" data-id="${esc(c.id)}">Delete</button>
            </td>
        </tr>`).join("");

    toggle("emptyMessage", list.length === 0);

    const month = todayStr().slice(0, 7);
    const active = data.customers.filter((c) => c.status === "Active").length;

    setText("totalCustomers", data.customers.length);
    setText("activeCustomers", active);
    setText("inactiveCustomers", data.customers.length - active);
    setText("newCustomers", data.customers.filter((c) => (c.createdAt || "").startsWith(month)).length);
}

/* =====================================================
   SALES & ORDERS
   ===================================================== */
function fillOrderCustomers(selectedId) {
    const select = $("orderCustomer");
    const options = data.customers
        .filter((c) => c.status === "Active" || c.id === selectedId)
        .map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`);
    select.innerHTML = '<option value="">Select customer</option>' + options.join("");
    select.value = selectedId || "";
}

function updateOrderTotal() {
    const qty = parseFloat($("orderQuantity").value) || 0;
    const price = parseFloat($("orderPrice").value) || 0;
    setText("orderTotalPreview", "₹" + round2(qty * price).toFixed(2));
}

function openOrderForm(order) {
    if (!order && data.customers.length === 0) {
        alert("Add a customer first, then create an order.");
        openSection("customers");
        return;
    }

    $("orderForm").reset();
    $("orderId").value = "";
    setText("orderFormTitle", "Create new order");
    fillOrderCustomers(order ? order.customerId : "");
    $("orderDate").value = todayStr();

    if (order) {
        setText("orderFormTitle", "Edit order " + order.id);
        $("orderId").value = order.id;
        $("orderProduct").value = order.product;
        $("orderQuantity").value = order.quantity;
        $("orderPrice").value = order.price;
        $("orderStatus").value = order.status;
        $("orderDate").value = order.date;
        $("orderNotes").value = order.notes || "";
    }

    updateOrderTotal();
    toggle("orderFormBox", true);
    $("orderProduct").focus();
}

function closeOrderForm() {
    toggle("orderFormBox", false);
    $("orderForm").reset();
    $("orderId").value = "";
    updateOrderTotal();
}

function saveOrder(event) {
    event.preventDefault();

    const id = $("orderId").value;
    const customer = data.customers.find((c) => c.id === $("orderCustomer").value);
    const existing = id ? data.orders.find((o) => o.id === id) : null;

    const quantity = parseInt($("orderQuantity").value, 10);
    const price = parseFloat($("orderPrice").value);
    const product = $("orderProduct").value.trim();

    if (!customer && !existing) return alert("Select a customer.");
    if (!product) return alert("Enter the product name.");
    if (!Number.isInteger(quantity) || quantity < 1) return alert("Quantity must be 1 or more.");
    if (!(price > 0)) return alert("Price must be greater than 0.");

    const record = {
        product,
        quantity,
        price,
        total: round2(quantity * price),
        status: $("orderStatus").value,
        date: $("orderDate").value,
        notes: $("orderNotes").value.trim()
    };

    if (customer) {
        record.customerId = customer.id;
        record.customerName = customer.name;
    }

    if (existing) {
        Object.assign(existing, record);
    } else {
        data.counters.order += 1;
        record.id = "ORD-" + String(data.counters.order).padStart(4, "0");
        data.orders.unshift(record);
    }

    saveData();
    closeOrderForm();
    renderAll();
}

function deleteOrder(id) {
    if (!confirm("Delete order " + id + "?")) return;
    data.orders = data.orders.filter((o) => o.id !== id);
    saveData();
    renderAll();
}

function markOrderPaid(id) {
    const order = data.orders.find((o) => o.id === id);
    if (!order) return;
    order.status = "Paid";
    saveData();
    renderAll();
}

function renderOrders() {
    const query = $("orderSearch").value.trim().toLowerCase();
    const filter = $("orderStatusFilter").value;

    const list = data.orders.filter((o) => {
        const matchesText = !query ||
            o.id.toLowerCase().includes(query) ||
            o.customerName.toLowerCase().includes(query) ||
            o.product.toLowerCase().includes(query);
        const matchesStatus = filter === "All" || o.status === filter;
        return matchesText && matchesStatus;
    });

    $("orderTableBody").innerHTML = list.map((o) => `
        <tr>
            <td>${esc(o.id)}</td>
            <td>${esc(o.customerName)}</td>
            <td>${esc(o.product)}</td>
            <td>${o.quantity}</td>
            <td>${money(o.total)}</td>
            <td><span class="badge ${o.status.toLowerCase()}">${esc(o.status)}</span></td>
            <td>${esc(o.date)}</td>
            <td>
                ${o.status === "Pending"
                    ? `<button type="button" class="small-btn good" data-action="pay-order" data-id="${esc(o.id)}">Mark paid</button>`
                    : ""}
                <button type="button" class="small-btn" data-action="edit-order" data-id="${esc(o.id)}">Edit</button>
                <button type="button" class="small-btn danger" data-action="delete-order" data-id="${esc(o.id)}">Delete</button>
            </td>
        </tr>`).join("");

    toggle("orderEmptyMessage", list.length === 0);

    setText("totalOrders", data.orders.length);
    setText("totalSales", money(paidTotal()));
    setText("paidOrders", data.orders.filter((o) => o.status === "Paid").length);
    setText("pendingOrders", data.orders.filter((o) => o.status === "Pending").length);
}

/* =====================================================
   EMPLOYEES & HR
   ===================================================== */
function openEmployeeForm(employee) {
    $("employeeForm").reset();
    $("employeeId").value = "";
    setText("employeeFormTitle", "Add employee");

    if (employee) {
        setText("employeeFormTitle", "Edit employee");
        $("employeeId").value = employee.id;
        $("employeeName").value = employee.name;
        $("employeeEmail").value = employee.email;
        $("employeePhone").value = employee.phone || "";
        $("employeeRole").value = employee.role;
        $("employeeSalary").value = employee.salary;
    }

    toggle("employeeFormBox", true);
    $("employeeName").focus();
}

function closeEmployeeForm() {
    toggle("employeeFormBox", false);
    $("employeeForm").reset();
    $("employeeId").value = "";
}

function saveEmployee(event) {
    event.preventDefault();

    const id = $("employeeId").value;
    const email = $("employeeEmail").value.trim().toLowerCase();
    const salary = parseFloat($("employeeSalary").value);

    if (!(salary >= 0)) return alert("Enter a valid monthly salary.");
    if (!id && limitReached("employees")) return alert(limitMessage("employees"));

    const duplicate = data.employees.some((e) => e.email === email && e.id !== id);
    if (duplicate) return alert("An employee with this email already exists.");

    const record = {
        name: $("employeeName").value.trim(),
        email,
        phone: $("employeePhone").value.trim(),
        role: $("employeeRole").value.trim(),
        salary
    };

    if (id) {
        const existing = data.employees.find((e) => e.id === id);
        if (existing) Object.assign(existing, record);
    } else {
        data.employees.unshift(Object.assign({ id: uid() }, record));
    }

    saveData();
    closeEmployeeForm();
    renderAll();
}

function deleteEmployee(id) {
    const employee = data.employees.find((e) => e.id === id);
    if (!employee) return;
    if (!confirm('Delete employee "' + employee.name + '"? Their attendance and leave records will also be removed.')) return;

    data.employees = data.employees.filter((e) => e.id !== id);
    data.leaves = data.leaves.filter((l) => l.employeeId !== id);
    Object.keys(data.attendance).forEach((date) => { delete data.attendance[date][id]; });

    saveData();
    renderAll();
}

function onLeaveToday(employeeId) {
    const today = todayStr();
    return data.leaves.some((l) => l.employeeId === employeeId && l.date === today);
}

function renderEmployees() {
    const query = $("employeeSearch").value.trim().toLowerCase();

    const list = data.employees.filter((e) =>
        !query ||
        e.name.toLowerCase().includes(query) ||
        e.email.toLowerCase().includes(query) ||
        e.role.toLowerCase().includes(query)
    );

    $("employeeTable").innerHTML = list.map((e) => `
        <tr>
            <td>${esc(e.name)}</td>
            <td>${esc(e.email)}</td>
            <td>${esc(e.phone || "-")}</td>
            <td>${esc(e.role)}</td>
            <td>${money(e.salary)}</td>
            <td>
                <button type="button" class="small-btn" data-action="edit-employee" data-id="${esc(e.id)}">Edit</button>
                <button type="button" class="small-btn danger" data-action="delete-employee" data-id="${esc(e.id)}">Delete</button>
            </td>
        </tr>`).join("");

    toggle("employeeEmptyMessage", list.length === 0);

    const today = todayStr();
    const todayAttendance = data.attendance[today] || {};
    const leaveCount = data.employees.filter((e) => onLeaveToday(e.id)).length;
    const presentCount = data.employees.filter((e) =>
        todayAttendance[e.id] === "Present" && !onLeaveToday(e.id)).length;

    setText("totalEmployees", data.employees.length);
    setText("presentEmployees", presentCount);
    setText("leaveEmployees", leaveCount);
    setText("payrollTotal", money(data.employees.reduce((sum, e) => sum + e.salary, 0)));

    // Keep leave dropdown in sync
    const select = $("leaveEmployee");
    const previous = select.value;
    select.innerHTML = '<option value="">Select employee</option>' +
        data.employees.map((e) => `<option value="${esc(e.id)}">${esc(e.name)}</option>`).join("");
    select.value = data.employees.some((e) => e.id === previous) ? previous : "";
}

function renderAttendance() {
    const box = $("attendanceList");

    if (data.employees.length === 0) {
        box.innerHTML = '<p class="empty-message">Add employees to mark attendance.</p>';
        return;
    }

    const todayAttendance = data.attendance[todayStr()] || {};

    box.innerHTML = data.employees.map((e) => {
        if (onLeaveToday(e.id)) {
            return `
            <div class="attendance-row">
                <div><strong>${esc(e.name)}</strong> <small>${esc(e.role)}</small></div>
                <span class="badge pending">On leave</span>
            </div>`;
        }

        const status = todayAttendance[e.id];
        return `
        <div class="attendance-row">
            <div><strong>${esc(e.name)}</strong> <small>${esc(e.role)}</small></div>
            <div>
                <button type="button" class="small-btn ${status === "Present" ? "active-good" : ""}"
                        data-action="attend" data-status="Present" data-id="${esc(e.id)}">Present</button>
                <button type="button" class="small-btn ${status === "Absent" ? "active-bad" : ""}"
                        data-action="attend" data-status="Absent" data-id="${esc(e.id)}">Absent</button>
            </div>
        </div>`;
    }).join("");
}

function markAttendance(id, status) {
    const today = todayStr();
    if (!data.attendance[today]) data.attendance[today] = {};
    data.attendance[today][id] = status;
    saveData();
    renderEmployees();
    renderAttendance();
}

function saveLeave(event) {
    event.preventDefault();

    const employeeId = $("leaveEmployee").value;
    const date = $("leaveDate").value;
    const reason = $("leaveReason").value.trim();

    if (!employeeId) return alert("Select an employee.");
    if (!reason) return alert("Enter the leave reason.");

    const duplicate = data.leaves.some((l) => l.employeeId === employeeId && l.date === date);
    if (duplicate) return alert("This employee already has leave on that date.");

    data.leaves.unshift({ id: uid(), employeeId, date, reason });
    saveData();

    $("leaveForm").reset();
    $("leaveDate").value = todayStr();
    renderAll();
}

function deleteLeave(id) {
    data.leaves = data.leaves.filter((l) => l.id !== id);
    saveData();
    renderAll();
}

function renderLeaves() {
    const list = data.leaves
        .slice()
        .sort((a, b) => b.date.localeCompare(a.date));

    $("leaveList").innerHTML = list.map((l) => {
        const employee = data.employees.find((e) => e.id === l.employeeId);
        return `
        <tr>
            <td>${esc(employee ? employee.name : "Unknown")}</td>
            <td>${esc(l.date)}</td>
            <td>${esc(l.reason)}</td>
            <td><button type="button" class="small-btn danger" data-action="delete-leave" data-id="${esc(l.id)}">Cancel</button></td>
        </tr>`;
    }).join("");

    toggle("leaveEmptyMessage", list.length === 0);
}

/* =====================================================
   FINANCE
   ===================================================== */
function financeTotals(list) {
    const income = round2(list.filter((t) => t.type === "Income").reduce((s, t) => s + t.amount, 0));
    const expenses = round2(list.filter((t) => t.type === "Expense").reduce((s, t) => s + t.amount, 0));
    return { income, expenses, profit: round2(income - expenses) };
}

function saveTransaction(event) {
    event.preventDefault();

    const amount = parseFloat($("financeAmount").value);
    const title = $("financeTitle").value.trim();

    if (!title) return alert("Enter a transaction title.");
    if (!(amount > 0)) return alert("Amount must be greater than 0.");

    data.finance.unshift({
        id: uid(),
        type: $("financeType").value,
        title,
        category: $("financeCategory").value,
        amount,
        date: $("financeDate").value,
        notes: $("financeNotes").value.trim()
    });

    saveData();
    $("financeForm").reset();
    $("financeDate").value = todayStr();
    renderAll();
}

function deleteTransaction(id) {
    if (!confirm("Delete this transaction?")) return;
    data.finance = data.finance.filter((t) => t.id !== id);
    saveData();
    renderAll();
}

function setMoneyColor(id, value) {
    const el = $(id);
    if (!el) return;
    el.style.color = value < 0 ? "var(--red)" : "";
}

function renderFinance() {
    const query = $("financeSearch").value.trim().toLowerCase();
    const filter = $("financeFilter").value;

    const list = data.finance
        .filter((t) => {
            const matchesText = !query ||
                t.title.toLowerCase().includes(query) ||
                t.category.toLowerCase().includes(query) ||
                (t.notes || "").toLowerCase().includes(query);
            const matchesType = filter === "All" || t.type === filter;
            return matchesText && matchesType;
        })
        .sort((a, b) => b.date.localeCompare(a.date));

    $("financeTable").innerHTML = list.map((t) => `
        <tr>
            <td>${esc(t.date)}</td>
            <td>${esc(t.title)}${t.notes ? `<small>${esc(t.notes)}</small>` : ""}</td>
            <td>${esc(t.category)}</td>
            <td><span class="badge ${t.type.toLowerCase()}">${esc(t.type)}</span></td>
            <td>${money(t.amount)}</td>
            <td><button type="button" class="small-btn danger" data-action="delete-transaction" data-id="${esc(t.id)}">Delete</button></td>
        </tr>`).join("");

    toggle("financeEmptyMessage", list.length === 0);

    const total = financeTotals(data.finance);
    setText("financeIncome", money(total.income));
    setText("financeExpenses", money(total.expenses));
    setText("financeProfit", money(total.profit));
    setMoneyColor("financeProfit", total.profit);

    const month = todayStr().slice(0, 7);
    const monthly = financeTotals(data.finance.filter((t) => t.date.startsWith(month)));
    setText("monthlyIncome", money(monthly.income));
    setText("monthlyExpenses", money(monthly.expenses));
    setText("monthlyProfit", money(monthly.profit));
    setMoneyColor("monthlyProfit", monthly.profit);
}

/* =====================================================
   INVENTORY
   ===================================================== */
function stockState(product) {
    if (product.stock <= 0) return { label: "Out of stock", cls: "inactive" };
    if (product.stock <= product.reorder) return { label: "Low stock", cls: "pending" };
    return { label: "In stock", cls: "active" };
}

function openProductForm(product) {
    $("productForm").reset();
    $("productId").value = "";
    setText("productFormTitle", "Add product");

    if (product) {
        setText("productFormTitle", "Edit product");
        $("productId").value = product.id;
        $("productName").value = product.name;
        $("productSku").value = product.sku || "";
        $("productCategory").value = product.category || "";
        $("productHsn").value = product.hsn || "";
        $("productCost").value = product.cost;
        $("productPrice").value = product.price;
        $("productStock").value = product.stock;
        $("productReorder").value = product.reorder;
    }

    toggle("productFormBox", true);
    $("productName").focus();
}

function closeProductForm() {
    toggle("productFormBox", false);
    $("productForm").reset();
    $("productId").value = "";
}

function saveProduct(event) {
    event.preventDefault();

    const id = $("productId").value;
    const name = $("productName").value.trim();
    const sku = $("productSku").value.trim();
    const cost = parseFloat($("productCost").value);
    const price = parseFloat($("productPrice").value);
    const stock = parseInt($("productStock").value, 10);
    const reorder = parseInt($("productReorder").value, 10);

    if (!name) return alert("Enter the product name.");
    if (!(cost >= 0)) return alert("Cost price cannot be negative.");
    if (!(price > 0)) return alert("Selling price must be greater than 0.");
    if (!Number.isInteger(stock) || stock < 0) return alert("Stock must be a whole number, 0 or more.");
    if (!Number.isInteger(reorder) || reorder < 0) return alert("Low stock alert must be a whole number, 0 or more.");

    if (sku && data.products.some((p) => p.id !== id && (p.sku || "").toLowerCase() === sku.toLowerCase())) {
        return alert("Another product already uses this SKU.");
    }

    const record = {
        name,
        sku,
        category: $("productCategory").value.trim(),
        hsn: $("productHsn").value.trim(),
        cost,
        price,
        stock,
        reorder
    };

    if (id) {
        const existing = data.products.find((p) => p.id === id);
        if (existing) Object.assign(existing, record);
    } else {
        data.products.unshift(Object.assign({ id: uid() }, record));
    }

    saveData();
    closeProductForm();
    renderAll();
}

function deleteProduct(id) {
    const product = data.products.find((p) => p.id === id);
    if (!product) return;
    if (!confirm('Delete product "' + product.name + '"? Existing invoices will keep their item details.')) return;

    data.products = data.products.filter((p) => p.id !== id);
    saveData();
    renderAll();
}

function adjustStock(id) {
    const product = data.products.find((p) => p.id === id);
    if (!product) return;

    const input = prompt(
        'Adjust stock for "' + product.name + '" (current: ' + product.stock + ').\n' +
        "Enter a number to add stock, or a negative number to remove stock:"
    );
    if (input === null) return;

    const change = parseInt(input, 10);
    if (!Number.isInteger(change) || change === 0) return alert("Enter a whole number, for example 10 or -3.");
    if (product.stock + change < 0) return alert("Stock cannot go below 0.");

    product.stock += change;
    saveData();
    renderAll();
}

function renderInventory() {
    const query = $("productSearch").value.trim().toLowerCase();
    const filter = $("productFilter").value;

    const list = data.products.filter((p) => {
        const matchesText = !query ||
            p.name.toLowerCase().includes(query) ||
            (p.sku || "").toLowerCase().includes(query) ||
            (p.category || "").toLowerCase().includes(query);
        const matchesStatus = filter === "All" || stockState(p).label === filter;
        return matchesText && matchesStatus;
    });

    $("productTableBody").innerHTML = list.map((p) => {
        const state = stockState(p);
        return `
        <tr>
            <td><strong>${esc(p.name)}</strong></td>
            <td>${esc(p.sku || "-")}</td>
            <td>${esc(p.category || "-")}</td>
            <td>${money(p.cost)}</td>
            <td>${money(p.price)}</td>
            <td>${p.stock}</td>
            <td><span class="badge ${state.cls}">${state.label}</span></td>
            <td>
                <button type="button" class="small-btn good" data-action="adjust-stock" data-id="${esc(p.id)}">Adjust stock</button>
                <button type="button" class="small-btn" data-action="edit-product" data-id="${esc(p.id)}">Edit</button>
                <button type="button" class="small-btn danger" data-action="delete-product" data-id="${esc(p.id)}">Delete</button>
            </td>
        </tr>`;
    }).join("");

    toggle("productEmptyMessage", list.length === 0);

    setText("totalProducts", data.products.length);
    setText("stockValue", money(stockValueAtCost()));
    setText("lowStockCount", data.products.filter((p) => p.stock > 0 && p.stock <= p.reorder).length);
    setText("outOfStockCount", data.products.filter((p) => p.stock <= 0).length);
}

function stockValueAtCost() {
    return round2(data.products.reduce((sum, p) => sum + p.cost * p.stock, 0));
}

/* =====================================================
   GST HELPERS (states, GSTIN, tax split, amount in words)
   ===================================================== */
const INDIAN_STATES = ["Andaman and Nicobar Islands", "Andhra Pradesh", "Arunachal Pradesh", "Assam", "Bihar", "Chandigarh", "Chhattisgarh",
    "Dadra and Nagar Haveli and Daman and Diu", "Delhi", "Goa", "Gujarat", "Haryana", "Himachal Pradesh", "Jammu and Kashmir", "Jharkhand",
    "Karnataka", "Kerala", "Ladakh", "Lakshadweep", "Madhya Pradesh", "Maharashtra", "Manipur", "Meghalaya", "Mizoram", "Nagaland", "Odisha",
    "Puducherry", "Punjab", "Rajasthan", "Sikkim", "Tamil Nadu", "Telangana", "Tripura", "Uttar Pradesh", "Uttarakhand", "West Bengal"];

function stateOptions(emptyLabel) {
    return '<option value="">' + esc(emptyLabel) + "</option>" +
        INDIAN_STATES.map((st) => `<option value="${esc(st)}">${esc(st)}</option>`).join("");
}

function fillStateSelects() {
    $("customerState").innerHTML = stateOptions("Not specified");
    $("bizState").innerHTML = stateOptions("Select your state");
}

function isValidGstin(value) {
    return /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(value);
}

// Same state -> CGST + SGST. Different state -> IGST. State missing -> one GST line.
function determineTaxType(sellerState, placeOfSupply) {
    if (!sellerState || !placeOfSupply) return "plain";
    return sellerState === placeOfSupply ? "intra" : "inter";
}

function invoiceTaxRows(invoice) {
    const half = invoice.taxRate / 2;
    if (invoice.taxType === "intra") return [["CGST (" + half + "%)", invoice.cgst], ["SGST (" + half + "%)", invoice.sgst]];
    if (invoice.taxType === "inter") return [["IGST (" + invoice.taxRate + "%)", invoice.igst]];
    return [["GST (" + invoice.taxRate + "%)", invoice.tax]];
}

function amountInWords(amount) {
    const ones = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve",
        "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
    const tens = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];
    const two = (n) => (n < 20 ? ones[n] : tens[Math.floor(n / 10)] + (n % 10 ? " " + ones[n % 10] : ""));
    const three = (n) => {
        const hundreds = Math.floor(n / 100);
        const rest = n % 100;
        return (hundreds ? ones[hundreds] + " Hundred" + (rest ? " " : "") : "") + (rest ? two(rest) : "");
    };
    const whole = (value) => {
        if (value === 0) return "Zero";
        let n = value;
        const parts = [];
        const crore = Math.floor(n / 10000000); n %= 10000000;
        const lakh = Math.floor(n / 100000); n %= 100000;
        const thousand = Math.floor(n / 1000); n %= 1000;
        if (crore) parts.push(three(crore) + " Crore");
        if (lakh) parts.push(two(lakh) + " Lakh");
        if (thousand) parts.push(two(thousand) + " Thousand");
        if (n) parts.push(three(n));
        return parts.join(" ");
    };

    const total = Math.round((Number(amount) || 0) * 100);
    const rupees = Math.floor(total / 100);
    const paise = total % 100;
    return "Rupees " + whole(rupees) + (paise ? " and " + two(paise) + " Paise" : "") + " Only";
}

/* =====================================================
   BILLING & INVOICES
   ===================================================== */
function invoicePaidTotal() {
    return round2(data.invoices
        .filter((i) => i.status === "Paid")
        .reduce((sum, i) => sum + i.total, 0));
}

function invoiceUnpaidTotal() {
    return round2(data.invoices
        .filter((i) => i.status === "Unpaid")
        .reduce((sum, i) => sum + i.total, 0));
}

function isOverdue(invoice) {
    return invoice.status === "Unpaid" && !!invoice.dueDate && invoice.dueDate < todayStr();
}

function invoiceDisplayStatus(invoice) {
    return isOverdue(invoice) ? "Overdue" : invoice.status;
}

function calcInvoiceTotals(items, discount, taxRate, taxType) {
    const subtotal = round2(items.reduce((sum, i) => sum + i.qty * i.price, 0));
    const safeDiscount = Math.min(Math.max(discount, 0), subtotal);
    const taxable = subtotal - safeDiscount;
    const tax = round2(taxable * taxRate / 100);

    let cgst = 0, sgst = 0, igst = 0;
    if (taxType === "intra") {
        cgst = round2(tax / 2);
        sgst = round2(tax - cgst);
    } else if (taxType === "inter") {
        igst = tax;
    }

    return {
        subtotal,
        discount: round2(safeDiscount),
        tax,
        cgst,
        sgst,
        igst,
        total: round2(taxable + tax)
    };
}

function productOptionsHTML(selectedId) {
    return '<option value="">Custom item</option>' + data.products.map((p) =>
        `<option value="${esc(p.id)}"${p.id === selectedId ? " selected" : ""}>${esc(p.name)} (stock ${p.stock})</option>`
    ).join("");
}

function addInvoiceItemRow() {
    const row = document.createElement("div");
    row.className = "item-row has-hsn";
    row.innerHTML = `
        <select class="item-product" aria-label="Product">${productOptionsHTML("")}</select>
        <input type="text" class="item-desc" placeholder="Description" aria-label="Description">
        <input type="text" class="item-hsn" placeholder="HSN/SAC" maxlength="8" aria-label="HSN or SAC code">
        <input type="number" class="item-qty" min="1" step="1" value="1" aria-label="Quantity">
        <input type="number" class="item-price" min="0.01" step="0.01" placeholder="Price" aria-label="Price">
        <span class="item-total">₹0</span>
        <button type="button" class="small-btn danger item-remove" aria-label="Remove item">✕</button>`;
    $("invoiceItems").appendChild(row);
}

function readInvoiceItems() {
    return Array.from($("invoiceItems").querySelectorAll(".item-row")).map((row) => ({
        row,
        productId: row.querySelector(".item-product").value,
        desc: row.querySelector(".item-desc").value.trim(),
        hsn: row.querySelector(".item-hsn").value.trim(),
        qty: parseInt(row.querySelector(".item-qty").value, 10),
        price: parseFloat(row.querySelector(".item-price").value)
    }));
}

function updateInvoiceTotals() {
    const items = readInvoiceItems();

    items.forEach((i) => {
        const lineTotal = (i.qty > 0 && i.price > 0) ? i.qty * i.price : 0;
        i.row.querySelector(".item-total").textContent = money(round2(lineTotal));
    });

    const valid = items
        .filter((i) => i.qty > 0 && i.price > 0)
        .map((i) => ({ qty: i.qty, price: i.price }));

    const taxType = determineTaxType((data.settings || {}).state, $("invoiceState").value);
    const totals = calcInvoiceTotals(
        valid,
        parseFloat($("invoiceDiscount").value) || 0,
        parseFloat($("invoiceTax").value) || 0,
        taxType
    );

    setText("invoiceTaxLabel", taxType === "intra" ? "CGST + SGST" : taxType === "inter" ? "IGST" : "GST");
    setText("invoiceSubtotal", "₹" + totals.subtotal.toFixed(2));
    setText("invoiceDiscountPreview", "₹" + totals.discount.toFixed(2));
    setText("invoiceTaxAmount", "₹" + totals.tax.toFixed(2));
    setText("invoiceGrand", "₹" + totals.total.toFixed(2));
}

function openInvoiceForm() {
    $("invoiceForm").reset();
    $("invoiceItems").innerHTML = "";

    $("invoiceCustomer").innerHTML = '<option value="">Select customer</option>' +
        '<option value="walkin">Walk-in customer</option>' +
        data.customers.map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join("");

    const due = new Date();
    due.setDate(due.getDate() + 7);
    $("invoiceDate").value = todayStr();
    $("invoiceDue").value = toDateStr(due);
    $("invoiceTax").value = "18";
    $("invoiceState").innerHTML = stateOptions("Not specified");
    $("invoiceState").value = (data.settings || {}).state || "";

    addInvoiceItemRow();
    updateInvoiceTotals();
    toggle("invoiceFormBox", true);
    $("invoiceCustomer").focus();
}

function closeInvoiceForm() {
    toggle("invoiceFormBox", false);
    $("invoiceForm").reset();
    $("invoiceItems").innerHTML = "";
}

function addInvoiceIncome(invoice) {
    data.finance.unshift({
        id: uid(),
        type: "Income",
        title: "Invoice " + invoice.id,
        category: "Sales",
        amount: invoice.total,
        date: todayStr(),
        notes: "Added automatically from billing",
        invoiceId: invoice.id
    });
}

function removeInvoiceIncome(invoiceId) {
    data.finance = data.finance.filter((t) => t.invoiceId !== invoiceId);
}

function restoreInvoiceStock(invoice) {
    invoice.items.forEach((item) => {
        if (!item.productId) return;
        const product = data.products.find((p) => p.id === item.productId);
        if (product) product.stock += item.qty;
    });
}

function saveInvoice(event) {
    event.preventDefault();

    const customerValue = $("invoiceCustomer").value;
    if (!customerValue) return alert("Select a customer or choose Walk-in customer.");

    const customer = data.customers.find((c) => c.id === customerValue);
    const date = $("invoiceDate").value;
    const dueDate = $("invoiceDue").value;

    if (dueDate && dueDate < date) return alert("Due date cannot be before the invoice date.");

    const rows = readInvoiceItems();
    if (rows.length === 0) return alert("Add at least one item.");

    for (let n = 0; n < rows.length; n++) {
        const r = rows[n];
        if (!r.desc) return alert("Item " + (n + 1) + ": enter a description or choose a product.");
        if (!Number.isInteger(r.qty) || r.qty < 1) return alert("Item " + (n + 1) + ": quantity must be 1 or more.");
        if (!(r.price > 0)) return alert("Item " + (n + 1) + ": price must be greater than 0.");
    }

    // Check stock for products (same product may appear on several rows)
    const needed = {};
    rows.forEach((r) => {
        if (r.productId) needed[r.productId] = (needed[r.productId] || 0) + r.qty;
    });
    for (const productId of Object.keys(needed)) {
        const product = data.products.find((p) => p.id === productId);
        if (!product) return alert("A selected product no longer exists. Remove that item and try again.");
        if (needed[productId] > product.stock) {
            return alert("Not enough stock for " + product.name + ". Available: " + product.stock + ", needed: " + needed[productId] + ".");
        }
    }

    const items = rows.map((r) => ({ productId: r.productId || "", desc: r.desc, hsn: r.hsn || "", qty: r.qty, price: r.price }));
    const discount = parseFloat($("invoiceDiscount").value) || 0;
    const taxRate = parseFloat($("invoiceTax").value) || 0;
    const subtotal = round2(items.reduce((sum, i) => sum + i.qty * i.price, 0));

    if (discount < 0) return alert("Discount cannot be negative.");
    if (discount > subtotal) return alert("Discount cannot be more than the subtotal.");

    const biz = data.settings || {};
    const placeOfSupply = $("invoiceState").value;
    const taxType = determineTaxType(biz.state, placeOfSupply);
    const totals = calcInvoiceTotals(items, discount, taxRate, taxType);

    data.counters.invoice += 1;
    const invoice = {
        id: "INV-" + String(data.counters.invoice).padStart(4, "0"),
        customerId: customer ? customer.id : "",
        customerName: customer ? customer.name : "Walk-in customer",
        date,
        dueDate,
        payment: $("invoicePayment").value,
        status: $("invoiceStatus").value,
        items,
        subtotal: totals.subtotal,
        discount: totals.discount,
        taxRate,
        tax: totals.tax,
        taxType,
        cgst: totals.cgst,
        sgst: totals.sgst,
        igst: totals.igst,
        placeOfSupply,
        customerGstin: customer ? customer.gstin || "" : "",
        customerAddress: customer ? customer.address || "" : "",
        seller: {
            name: currentUser.business,
            gstin: biz.gstin || "",
            address: biz.address || "",
            phone: biz.phone || "",
            state: biz.state || "",
            payment: biz.payment || ""
        },
        total: totals.total,
        paidAt: $("invoiceStatus").value === "Paid" ? date : "",
        notes: $("invoiceNotes").value.trim()
    };

    // Deduct stock
    Object.keys(needed).forEach((productId) => {
        const product = data.products.find((p) => p.id === productId);
        product.stock -= needed[productId];
    });

    data.invoices.unshift(invoice);
    if (invoice.status === "Paid") addInvoiceIncome(invoice);

    saveData();
    closeInvoiceForm();
    renderAll();
}

function markInvoicePaid(id) {
    const invoice = data.invoices.find((i) => i.id === id);
    if (!invoice || invoice.status !== "Unpaid") return;

    invoice.status = "Paid";
    invoice.paidAt = todayStr();
    removeInvoiceIncome(id);
    addInvoiceIncome(invoice);
    saveData();
    renderAll();
}

function cancelInvoice(id) {
    const invoice = data.invoices.find((i) => i.id === id);
    if (!invoice || invoice.status === "Cancelled") return;
    if (!confirm("Cancel invoice " + id + "? Stock will be returned to inventory.")) return;

    restoreInvoiceStock(invoice);
    removeInvoiceIncome(id);
    invoice.status = "Cancelled";
    saveData();
    renderAll();
}

function deleteInvoice(id) {
    const invoice = data.invoices.find((i) => i.id === id);
    if (!invoice) return;
    if (!confirm("Delete invoice " + id + "? This cannot be undone.")) return;

    if (invoice.status !== "Cancelled") restoreInvoiceStock(invoice);
    removeInvoiceIncome(id);
    data.invoices = data.invoices.filter((i) => i.id !== id);
    saveData();
    renderAll();
}

function printInvoice(id) {
    const invoice = data.invoices.find((i) => i.id === id);
    if (!invoice) return;

    const seller = invoice.seller || { name: currentUser.business, gstin: "", address: "", phone: "", state: "", payment: "" };

    const rows = invoice.items.map((item, n) => `
        <tr>
            <td>${n + 1}</td>
            <td>${esc(item.desc)}</td>
            <td>${esc(item.hsn || "")}</td>
            <td class="num">${item.qty}</td>
            <td class="num">${money(item.price)}</td>
            <td class="num">${money(round2(item.qty * item.price))}</td>
        </tr>`).join("");

    const taxRows = invoiceTaxRows(invoice)
        .map((r) => `<div><span>${esc(r[0])}</span><span>${money(r[1])}</span></div>`).join("");

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>${esc(invoice.id)}</title>
<style>
    body { font-family: Arial, sans-serif; color: #1e2638; margin: 40px; font-size: 14px; }
    h1 { margin: 0 0 4px; font-size: 26px; }
    .top { display: flex; justify-content: space-between; gap: 20px; margin-bottom: 22px; }
    .muted { color: #6a7389; }
    .pre { white-space: pre-line; }
    table { width: 100%; border-collapse: collapse; margin-top: 10px; }
    th, td { text-align: left; padding: 9px 8px; border-bottom: 1px solid #dde2ec; }
    .num { text-align: right; }
    .totals { margin: 18px 0 0 auto; width: 300px; }
    .totals div { display: flex; justify-content: space-between; padding: 5px 0; }
    .grand { border-top: 2px solid #1e2638; font-weight: bold; font-size: 17px; margin-top: 6px; padding-top: 10px !important; }
    .stamp { display: inline-block; border: 2px solid #1e2638; padding: 2px 10px; font-weight: bold; }
</style>
</head>
<body>
    <div class="top">
        <div>
            <h1>${esc(seller.name || currentUser.business)}</h1>
            ${seller.gstin ? `<div>GSTIN: ${esc(seller.gstin)}</div>` : ""}
            ${seller.address ? `<div class="pre">${esc(seller.address)}</div>` : ""}
            ${seller.phone ? `<div>Phone: ${esc(seller.phone)}</div>` : ""}
            ${seller.state ? `<div>State: ${esc(seller.state)}</div>` : ""}
        </div>
        <div style="text-align:right">
            <h2 style="margin:0">Tax invoice ${esc(invoice.id)}</h2>
            <div class="stamp">${esc(invoiceDisplayStatus(invoice).toUpperCase())}</div>
            <div style="margin-top:8px">Date: ${esc(formatDate(invoice.date))}</div>
            ${invoice.dueDate ? `<div>Due: ${esc(formatDate(invoice.dueDate))}</div>` : ""}
            <div>Payment: ${esc(invoice.payment)}</div>
            ${invoice.placeOfSupply ? `<div>Place of supply: ${esc(invoice.placeOfSupply)}</div>` : ""}
        </div>
    </div>

    <div style="margin-bottom:18px">
        <div class="muted">Billed to</div>
        <strong>${esc(invoice.customerName)}</strong>
        ${invoice.customerGstin ? `<div>GSTIN: ${esc(invoice.customerGstin)}</div>` : ""}
        ${invoice.customerAddress ? `<div class="pre">${esc(invoice.customerAddress)}</div>` : ""}
    </div>

    <table>
        <thead>
            <tr><th>#</th><th>Description</th><th>HSN/SAC</th><th class="num">Qty</th><th class="num">Price</th><th class="num">Amount</th></tr>
        </thead>
        <tbody>${rows}</tbody>
    </table>

    <div class="totals">
        <div><span>Subtotal</span><span>${money(invoice.subtotal)}</span></div>
        ${invoice.discount ? `<div><span>Discount</span><span>- ${money(invoice.discount)}</span></div>` : ""}
        ${taxRows}
        <div class="grand"><span>Total</span><span>${money(invoice.total)}</span></div>
    </div>

    <p><strong>Amount in words:</strong> ${esc(amountInWords(invoice.total))}</p>
    ${seller.payment ? `<p class="pre"><strong>Payment details</strong><br>${esc(seller.payment)}</p>` : ""}
    ${invoice.notes ? `<p class="muted pre">${esc(invoice.notes)}</p>` : ""}
    <p class="muted" style="margin-top:34px">Thank you for your business. This is a computer generated invoice.</p>
</body>
</html>`;

    const win = window.open("", "_blank");
    if (!win) return alert("Your browser blocked the print window. Allow pop-ups for this page and try again.");

    win.document.open();
    win.document.write(html);
    win.document.close();
    win.focus();
    setTimeout(() => win.print(), 300);
}

function renderBilling() {
    const query = $("invoiceSearch").value.trim().toLowerCase();
    const filter = $("invoiceFilter").value;

    const list = data.invoices.filter((i) => {
        const matchesText = !query ||
            i.id.toLowerCase().includes(query) ||
            i.customerName.toLowerCase().includes(query);
        const matchesStatus = filter === "All" || invoiceDisplayStatus(i) === filter;
        return matchesText && matchesStatus;
    });

    $("invoiceTableBody").innerHTML = list.map((i) => {
        const status = invoiceDisplayStatus(i);
        return `
        <tr>
            <td><strong>${esc(i.id)}</strong></td>
            <td>${esc(i.customerName)}</td>
            <td>${esc(i.date)}</td>
            <td>${esc(i.dueDate || "-")}</td>
            <td>${money(i.total)}</td>
            <td><span class="badge ${status.toLowerCase()}">${esc(status)}</span></td>
            <td>
                <button type="button" class="small-btn" data-action="print-invoice" data-id="${esc(i.id)}">Print</button>
                <button type="button" class="small-btn" data-action="pdf-invoice" data-id="${esc(i.id)}">PDF</button>
                <button type="button" class="small-btn good" data-action="wa-invoice" data-id="${esc(i.id)}">WhatsApp</button>
                ${i.status === "Unpaid"
                    ? `<button type="button" class="small-btn good" data-action="pay-invoice" data-id="${esc(i.id)}">Mark paid</button>`
                    : ""}
                ${i.status !== "Cancelled"
                    ? `<button type="button" class="small-btn" data-action="cancel-invoice" data-id="${esc(i.id)}">Cancel</button>`
                    : ""}
                <button type="button" class="small-btn danger" data-action="delete-invoice" data-id="${esc(i.id)}">Delete</button>
            </td>
        </tr>`;
    }).join("");

    toggle("invoiceEmptyMessage", list.length === 0);

    setText("totalInvoices", data.invoices.length);
    setText("invoicePaidAmount", money(invoicePaidTotal()));
    setText("invoiceUnpaidAmount", money(invoiceUnpaidTotal()));
    setText("overdueInvoices", data.invoices.filter(isOverdue).length);
}

/* =====================================================
   PURCHASES & SUPPLIERS
   ===================================================== */
function openSupplierForm(supplier) {
    $("supplierForm").reset();
    $("supplierId").value = "";
    setText("supplierFormTitle", "Add supplier");

    if (supplier) {
        setText("supplierFormTitle", "Edit supplier");
        $("supplierId").value = supplier.id;
        $("supplierName").value = supplier.name;
        $("supplierPhone").value = supplier.phone || "";
        $("supplierEmail").value = supplier.email || "";
        $("supplierGstin").value = supplier.gstin || "";
        $("supplierAddress").value = supplier.address || "";
    }

    toggle("supplierFormBox", true);
    $("supplierName").focus();
}

function closeSupplierForm() {
    toggle("supplierFormBox", false);
    $("supplierForm").reset();
    $("supplierId").value = "";
}

function saveSupplier(event) {
    event.preventDefault();

    const id = $("supplierId").value;
    const name = $("supplierName").value.trim();
    const phone = $("supplierPhone").value.trim();
    if (!name) return alert("Enter the supplier name.");
    if (phone && !/^[0-9+\-\s()]{7,15}$/.test(phone)) return alert("Enter a valid phone number (7 to 15 digits).");

    const record = {
        name,
        phone,
        email: $("supplierEmail").value.trim(),
        gstin: $("supplierGstin").value.trim().toUpperCase(),
        address: $("supplierAddress").value.trim()
    };

    if (id) {
        const existing = data.suppliers.find((s) => s.id === id);
        if (existing) {
            Object.assign(existing, record);
            data.purchases.forEach((p) => { if (p.supplierId === id) p.supplierName = name; });
        }
    } else {
        data.suppliers.unshift(Object.assign({ id: uid(), createdAt: todayStr() }, record));
    }

    saveData();
    closeSupplierForm();
    renderAll();
}

function deleteSupplier(id) {
    const supplier = data.suppliers.find((s) => s.id === id);
    if (!supplier) return;
    if (!confirm('Delete supplier "' + supplier.name + '"? Their past purchases will stay in the list.')) return;

    data.suppliers = data.suppliers.filter((s) => s.id !== id);
    saveData();
    renderAll();
}

function renderSuppliers() {
    $("supplierTableBody").innerHTML = data.suppliers.map((s) => {
        const mine = data.purchases.filter((p) => p.supplierId === s.id && p.status !== "Cancelled");
        const total = round2(mine.reduce((sum, p) => sum + p.total, 0));
        return `
        <tr>
            <td><strong>${esc(s.name)}</strong>${s.gstin ? `<small>GSTIN ${esc(s.gstin)}</small>` : ""}</td>
            <td>${esc(s.phone || "-")}</td>
            <td>${esc(s.email || "-")}</td>
            <td>${mine.length} (${money(total)})</td>
            <td>
                <button type="button" class="small-btn" data-action="edit-supplier" data-id="${esc(s.id)}">Edit</button>
                <button type="button" class="small-btn danger" data-action="delete-supplier" data-id="${esc(s.id)}">Delete</button>
            </td>
        </tr>`;
    }).join("");
    toggle("supplierEmptyMessage", data.suppliers.length === 0);
    setText("supplierCount", data.suppliers.length);
}

function addPurchaseItemRow() {
    const row = document.createElement("div");
    row.className = "item-row";
    row.innerHTML = `
        <select class="pitem-product" aria-label="Product">${productOptionsHTML("")}</select>
        <input type="text" class="pitem-desc" placeholder="Description" aria-label="Description">
        <input type="number" class="pitem-qty" min="1" step="1" value="1" aria-label="Quantity">
        <input type="number" class="pitem-cost" min="0.01" step="0.01" placeholder="Cost each" aria-label="Cost each">
        <span class="item-total">₹0</span>
        <button type="button" class="small-btn danger pitem-remove" aria-label="Remove item">✕</button>`;
    $("purchaseItems").appendChild(row);
}

function readPurchaseItems() {
    return Array.from($("purchaseItems").querySelectorAll(".item-row")).map((row) => ({
        row,
        productId: row.querySelector(".pitem-product").value,
        desc: row.querySelector(".pitem-desc").value.trim(),
        qty: parseInt(row.querySelector(".pitem-qty").value, 10),
        cost: parseFloat(row.querySelector(".pitem-cost").value)
    }));
}

function updatePurchaseTotals() {
    let total = 0;
    readPurchaseItems().forEach((i) => {
        const line = (i.qty > 0 && i.cost > 0) ? round2(i.qty * i.cost) : 0;
        i.row.querySelector(".item-total").textContent = money(line);
        total += line;
    });
    setText("purchaseTotalPreview", "₹" + round2(total).toFixed(2));
}

function openPurchaseForm() {
    if (data.suppliers.length === 0) {
        alert("Add a supplier first, then record a purchase.");
        openSupplierForm();
        return;
    }

    $("purchaseForm").reset();
    $("purchaseItems").innerHTML = "";
    $("purchaseSupplier").innerHTML = '<option value="">Select supplier</option>' +
        data.suppliers.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join("");
    $("purchaseDate").value = todayStr();

    addPurchaseItemRow();
    updatePurchaseTotals();
    toggle("purchaseFormBox", true);
    $("purchaseSupplier").focus();
}

function closePurchaseForm() {
    toggle("purchaseFormBox", false);
    $("purchaseForm").reset();
    $("purchaseItems").innerHTML = "";
}

function addPurchaseExpense(purchase) {
    data.finance.unshift({
        id: uid(),
        type: "Expense",
        title: "Purchase " + purchase.id + " - " + purchase.supplierName,
        category: "Purchase",
        amount: purchase.total,
        date: todayStr(),
        notes: "Added automatically from purchases",
        purchaseId: purchase.id
    });
}

function removePurchaseExpense(purchaseId) {
    data.finance = data.finance.filter((t) => t.purchaseId !== purchaseId);
}

function savePurchase(event) {
    event.preventDefault();

    const supplier = data.suppliers.find((s) => s.id === $("purchaseSupplier").value);
    if (!supplier) return alert("Select a supplier.");

    const rows = readPurchaseItems();
    if (rows.length === 0) return alert("Add at least one item.");

    for (let n = 0; n < rows.length; n++) {
        const r = rows[n];
        if (!r.desc) return alert("Item " + (n + 1) + ": enter a description or choose a product.");
        if (!Number.isInteger(r.qty) || r.qty < 1) return alert("Item " + (n + 1) + ": quantity must be 1 or more.");
        if (!(r.cost > 0)) return alert("Item " + (n + 1) + ": cost must be greater than 0.");
    }

    const items = rows.map((r) => ({ productId: r.productId || "", desc: r.desc, qty: r.qty, cost: r.cost }));
    data.counters.purchase = (data.counters.purchase || 0) + 1;

    const purchase = {
        id: "PUR-" + String(data.counters.purchase).padStart(4, "0"),
        supplierId: supplier.id,
        supplierName: supplier.name,
        date: $("purchaseDate").value,
        status: $("purchaseStatus").value,
        items,
        total: round2(items.reduce((sum, i) => sum + i.qty * i.cost, 0)),
        paidAt: $("purchaseStatus").value === "Paid" ? todayStr() : "",
        notes: $("purchaseNotes").value.trim()
    };

    items.forEach((item) => {
        const product = data.products.find((p) => p.id === item.productId);
        if (!product) return;
        product.stock += item.qty;
        product.cost = item.cost;
    });

    data.purchases.unshift(purchase);
    if (purchase.status === "Paid") addPurchaseExpense(purchase);

    saveData();
    closePurchaseForm();
    renderAll();
}

function markPurchasePaid(id) {
    const purchase = data.purchases.find((p) => p.id === id);
    if (!purchase || purchase.status !== "Unpaid") return;

    purchase.status = "Paid";
    purchase.paidAt = todayStr();
    removePurchaseExpense(id);
    addPurchaseExpense(purchase);
    saveData();
    renderAll();
}

// Takes the bought quantity back out of stock. Returns false (and tells the user) if it was already sold.
function reversePurchaseStock(purchase) {
    for (const item of purchase.items) {
        const product = data.products.find((p) => p.id === item.productId);
        if (product && product.stock < item.qty) {
            alert("Cannot do this: part of the stock from " + purchase.id + " (" + product.name + ") has already been sold.");
            return false;
        }
    }
    purchase.items.forEach((item) => {
        const product = data.products.find((p) => p.id === item.productId);
        if (product) product.stock -= item.qty;
    });
    return true;
}

function cancelPurchase(id) {
    const purchase = data.purchases.find((p) => p.id === id);
    if (!purchase || purchase.status === "Cancelled") return;
    if (!confirm("Cancel purchase " + id + "? Its stock will be removed from inventory.")) return;
    if (!reversePurchaseStock(purchase)) return;

    removePurchaseExpense(id);
    purchase.status = "Cancelled";
    saveData();
    renderAll();
}

function deletePurchase(id) {
    const purchase = data.purchases.find((p) => p.id === id);
    if (!purchase) return;
    if (!confirm("Delete purchase " + id + "? This cannot be undone.")) return;
    if (purchase.status !== "Cancelled" && !reversePurchaseStock(purchase)) return;

    removePurchaseExpense(id);
    data.purchases = data.purchases.filter((p) => p.id !== id);
    saveData();
    renderAll();
}

function payableTotal() {
    return round2(data.purchases.filter((p) => p.status === "Unpaid").reduce((s, p) => s + p.total, 0));
}

function renderPurchases() {
    const query = $("purchaseSearch").value.trim().toLowerCase();
    const filter = $("purchaseFilter").value;

    const list = data.purchases.filter((p) => {
        const matchesText = !query || p.id.toLowerCase().includes(query) || p.supplierName.toLowerCase().includes(query);
        return matchesText && (filter === "All" || p.status === filter);
    });

    $("purchaseTableBody").innerHTML = list.map((p) => `
        <tr>
            <td><strong>${esc(p.id)}</strong></td>
            <td>${esc(p.supplierName)}</td>
            <td>${esc(p.date)}</td>
            <td>${p.items.length}</td>
            <td>${money(p.total)}</td>
            <td><span class="badge ${p.status.toLowerCase()}">${esc(p.status)}</span></td>
            <td>
                ${p.status === "Unpaid"
                    ? `<button type="button" class="small-btn good" data-action="pay-purchase" data-id="${esc(p.id)}">Mark paid</button>`
                    : ""}
                ${p.status !== "Cancelled"
                    ? `<button type="button" class="small-btn" data-action="cancel-purchase" data-id="${esc(p.id)}">Cancel</button>`
                    : ""}
                <button type="button" class="small-btn danger" data-action="delete-purchase" data-id="${esc(p.id)}">Delete</button>
            </td>
        </tr>`).join("");
    toggle("purchaseEmptyMessage", list.length === 0);

    setText("totalPurchases", data.purchases.filter((p) => p.status !== "Cancelled").length);
    setText("purchasePaid", money(round2(data.purchases.filter((p) => p.status === "Paid").reduce((s, p) => s + p.total, 0))));
    setText("purchasePayable", money(payableTotal()));
}

/* =====================================================
   WHATSAPP, AI ASSISTANT HELPERS
   ===================================================== */
function whatsappInvoice(id) {
    const invoice = data.invoices.find((i) => i.id === id);
    if (!invoice) return;

    const customer = data.customers.find((c) => c.id === invoice.customerId);
    let phone = customer ? customer.phone : "";
    if (!phone) phone = prompt("Enter the customer's WhatsApp number with country code (example 919876543210):") || "";

    let digits = phone.replace(/\D/g, "");
    if (!digits) return;
    if (digits.length === 10) digits = "91" + digits;
    if (digits.length < 11 || digits.length > 15) return alert("That phone number does not look right.");

    const text = invoice.status === "Unpaid"
        ? "Hello " + invoice.customerName + ",\nA payment of " + money(invoice.total) + " for invoice " + invoice.id +
          (invoice.dueDate ? " is due on " + formatDate(invoice.dueDate) : " is pending") + ".\nThank you.\n- " + currentUser.business
        : "Hello " + invoice.customerName + ",\nThank you! Invoice " + invoice.id + " for " + money(invoice.total) +
          " is " + invoice.status.toLowerCase() + ".\n- " + currentUser.business;

    window.open("https://wa.me/" + digits + "?text=" + encodeURIComponent(text), "_blank", "noopener");
}

function buildAssistantContext() {
    const key = todayStr().slice(0, 7);
    const a = analyseMonth(key);
    const prev = analyseMonth(previousMonth(key));
    const names = (list) => list.map((x) => x.name + " " + money(x.total)).join("; ") || "none";
    const overdue = data.invoices.filter(isOverdue);

    const lines = [
        "Business: " + currentUser.business + ". Today: " + todayStr() + ".",
        monthLabel(key) + ": sales before GST " + money(a.sales) + ", other income " + money(a.otherIncome) +
            ", expenses " + money(a.expenses) + ", net profit " + money(a.profit) + ", GST collected " + money(a.gst) +
            ", new customers " + a.newCustomers + ", invoices issued " + a.invoicesIssued + ".",
        monthLabel(previousMonth(key)) + ": sales " + money(prev.sales) + ", expenses " + money(prev.expenses) + ", net profit " + money(prev.profit) + ".",
        "Top customers this month: " + names(a.topCustomers) + ".",
        "Top products this month: " + names(a.topProducts) + ".",
        "Expenses by category this month: " + names(a.expenseCategories) + ".",
        "Customers: " + data.customers.length + " (" + data.customers.filter((c) => c.status === "Active").length + " active).",
        "Unpaid invoices: " + data.invoices.filter((i) => i.status === "Unpaid").length + " worth " + money(invoiceUnpaidTotal()) +
            "; overdue: " + overdue.length + ". Pending orders: " + data.orders.filter((o) => o.status === "Pending").length + " worth " + money(pendingTotal()) +
            ". Owed to suppliers: " + money(payableTotal()) + ".",
        "Employees: " + data.employees.length + ", monthly payroll " + money(data.employees.reduce((s, e) => s + e.salary, 0)) + ".",
        "Products (name: stock, selling price): " + (data.products.slice(0, 40).map((p) => p.name + ": " + p.stock + ", " + money(p.price)).join("; ") || "none") + ".",
        "Recent invoices: " + (data.invoices.slice(0, 15).map((i) => i.id + " " + i.customerName + " " + i.date + " " + i.status + " " + money(i.total)).join("; ") || "none") + ".",
        "Recent orders: " + (data.orders.slice(0, 15).map((o) => o.id + " " + o.customerName + " " + o.product + " " + o.status + " " + money(o.total)).join("; ") || "none") + "."
    ];
    return lines.join("\n").slice(0, 11500);
}

let chatHistory = [];

async function handleChat(text) {
    const message = text.trim();
    if (!message) return;

    addChatMessage(message, "user");

    const useAi = paymentConfig && paymentConfig.aiReady && planOf(currentUser).ai;
    if (!useAi) {
        setTimeout(() => addChatMessage(answerQuestion(message), "bot"), 300);
        return;
    }

    const bubble = addChatMessage("Thinking...", "bot");
    try {
        const res = await api("POST", "/api/assistant", {
            message,
            context: buildAssistantContext(),
            history: chatHistory.slice(-6)
        });
        bubble.textContent = res.answer;
        chatHistory.push({ role: "user", content: message }, { role: "assistant", content: res.answer });
    } catch (err) {
        if (err.status === 401) return handleSessionExpired();
        bubble.textContent = answerQuestion(message) + (err.status === 429 ? "\n\n(AI limit reached for now, so this is a simple answer.)" : "");
    }
    $("chatBox").scrollTop = $("chatBox").scrollHeight;
}

/* =====================================================
   MONTHLY ANALYSIS, CHARTS AND PDF REPORTS
   ===================================================== */
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function monthLabel(key) {
    const parts = key.split("-");
    return MONTH_NAMES[Number(parts[1]) - 1] + " " + parts[0];
}

function shortMonth(key) {
    const parts = key.split("-");
    return MONTH_NAMES[Number(parts[1]) - 1] + " " + parts[0].slice(2);
}

function previousMonth(key) {
    let year = Number(key.split("-")[0]);
    let month = Number(key.split("-")[1]) - 1;
    if (month === 0) { month = 12; year -= 1; }
    return year + "-" + String(month).padStart(2, "0");
}

function lastMonths(key, count) {
    const list = [key];
    while (list.length < count) list.unshift(previousMonth(list[0]));
    return list;
}

function selectedMonth() {
    return ($("reportMonth") && $("reportMonth").value) || todayStr().slice(0, 7);
}

/*  Sales = paid orders + paid invoices (before GST).
    Other income = income entries in Finance that did not come from an invoice.
    Profit = sales + other income - expenses.  */
function analyseMonth(key) {
    const inMonth = (d) => (d || "").slice(0, 7) === key;

    const orders = data.orders.filter((o) => o.status === "Paid" && inMonth(o.date));
    const invoices = data.invoices.filter((i) => i.status === "Paid" && inMonth(i.paidAt || i.date));
    const finance = data.finance.filter((t) => inMonth(t.date));

    const orderSales = round2(orders.reduce((s, o) => s + o.total, 0));
    const invoiceSales = round2(invoices.reduce((s, i) => s + (i.subtotal - i.discount), 0));
    const gst = round2(invoices.reduce((s, i) => s + i.tax, 0));
    const otherIncome = round2(finance
        .filter((t) => t.type === "Income" && !t.invoiceId)
        .reduce((s, t) => s + t.amount, 0));
    const expenseRows = finance.filter((t) => t.type === "Expense");
    const expenses = round2(expenseRows.reduce((s, t) => s + t.amount, 0));

    const sales = round2(orderSales + invoiceSales);
    const income = round2(sales + otherIncome);

    const customers = {};
    orders.forEach((o) => { customers[o.customerName] = (customers[o.customerName] || 0) + o.total; });
    invoices.forEach((i) => { customers[i.customerName] = (customers[i.customerName] || 0) + i.subtotal - i.discount; });

    const products = {};
    const addProduct = (name, qty, total) => {
        const p = products[name] || (products[name] = { name, qty: 0, total: 0 });
        p.qty += qty;
        p.total += total;
    };
    orders.forEach((o) => addProduct(o.product, o.quantity, o.total));
    invoices.forEach((i) => i.items.forEach((it) => addProduct(it.desc, it.qty, it.qty * it.price)));

    const categories = {};
    expenseRows.forEach((t) => { categories[t.category] = (categories[t.category] || 0) + t.amount; });

    return {
        key,
        orderSales,
        invoiceSales,
        sales,
        gst,
        otherIncome,
        income,
        expenses,
        profit: round2(income - expenses),
        newCustomers: data.customers.filter((c) => inMonth(c.createdAt)).length,
        invoicesIssued: data.invoices.filter((i) => inMonth(i.date) && i.status !== "Cancelled").length,
        topCustomers: Object.entries(customers)
            .map(([name, total]) => ({ name, total: round2(total) }))
            .sort((a, b) => b.total - a.total).slice(0, 5),
        topProducts: Object.values(products)
            .map((p) => ({ name: p.name, qty: p.qty, total: round2(p.total) }))
            .sort((a, b) => b.total - a.total).slice(0, 5),
        expenseCategories: Object.entries(categories)
            .map(([name, total]) => ({ name, total: round2(total) }))
            .sort((a, b) => b.total - a.total)
    };
}

function trendFor(key, count) {
    return lastMonths(key, count).map((k) => {
        const a = analyseMonth(k);
        return { key: k, label: shortMonth(k), income: a.income, expenses: a.expenses, profit: a.profit };
    });
}

function changeText(current, previous) {
    if (!previous) return current ? "new" : "-";
    const pct = Math.round(((current - previous) / Math.abs(previous)) * 100);
    return (pct > 0 ? "+" : "") + pct + "%";
}

function trendHTML(current, previous, goodWhenUp) {
    if (!previous && !current) return '<span class="trend flat">No change</span>';
    if (!previous) return '<span class="trend up">New this month</span>';
    const pct = Math.round(((current - previous) / Math.abs(previous)) * 100);
    if (pct === 0) return '<span class="trend flat">No change vs last month</span>';
    const good = goodWhenUp ? pct > 0 : pct < 0;
    return `<span class="trend ${good ? "up" : "down"}">${pct > 0 ? "▲" : "▼"} ${Math.abs(pct)}% vs last month</span>`;
}

function niceMax(value) {
    if (value <= 0) return 100;
    const power = Math.pow(10, Math.floor(Math.log10(value)));
    const n = value / power;
    return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * power;
}

function compactMoney(n) {
    const abs = Math.abs(n);
    if (abs >= 1e7) return (n / 1e7).toFixed(1).replace(/\.0$/, "") + "Cr";
    if (abs >= 1e5) return (n / 1e5).toFixed(1).replace(/\.0$/, "") + "L";
    if (abs >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, "") + "k";
    return String(Math.round(n));
}

function renderTrendChart(containerId, endKey, count) {
    const box = $(containerId);
    if (!box) return;

    const points = trendFor(endKey, count);
    const maxValue = Math.max.apply(null, points.map((p) => Math.max(p.income, p.expenses)).concat([0]));

    if (maxValue <= 0) {
        box.innerHTML = '<p class="empty-message">No income or expenses recorded in these months yet.</p>';
        return;
    }

    const narrow = window.innerWidth < 640;
    const W = narrow ? 360 : 720, H = narrow ? 240 : 260, padL = narrow ? 40 : 50, padR = 6, padT = 12, padB = 30;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    const top = niceMax(maxValue);
    const group = plotW / points.length;
    const barW = Math.min(22, group * 0.34);

    let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Income and expenses for the last ${count} months" preserveAspectRatio="xMidYMid meet">`;

    for (let i = 0; i <= 4; i++) {
        const value = (top / 4) * i;
        const y = padT + plotH - (value / top) * plotH;
        svg += `<line class="grid" x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}"></line>`;
        svg += `<text class="axis" x="${padL - 6}" y="${y + 4}" text-anchor="end">${compactMoney(value)}</text>`;
    }

    points.forEach((p, idx) => {
        const cx = padL + group * idx + group / 2;
        const incomeH = (p.income / top) * plotH;
        const expenseH = (p.expenses / top) * plotH;

        svg += `<rect class="bar-income" x="${cx - barW - 1}" y="${padT + plotH - incomeH}" width="${barW}" height="${incomeH}" rx="2"><title>${p.label} income ${money(p.income)}</title></rect>`;
        svg += `<rect class="bar-expense" x="${cx + 1}" y="${padT + plotH - expenseH}" width="${barW}" height="${expenseH}" rx="2"><title>${p.label} expenses ${money(p.expenses)}</title></rect>`;
        svg += `<text class="axis" x="${cx}" y="${H - 10}" text-anchor="middle">${p.label}</text>`;
    });

    svg += "</svg>";
    box.innerHTML = svg;
}

function hbarsHTML(items, emptyText) {
    if (items.length === 0) return `<p class="empty-message">${esc(emptyText)}</p>`;
    const max = Math.max.apply(null, items.map((i) => i.total));
    return items.map((i) => `
        <div class="hbar">
            <span class="hbar-label">${esc(i.name)}</span>
            <div class="hbar-track"><div class="hbar-fill" style="width:${Math.max(3, Math.round((i.total / max) * 100))}%"></div></div>
            <strong>${money(i.total)}</strong>
        </div>`).join("");
}

function renderAnalysis() {
    const key = selectedMonth();
    const a = analyseMonth(key);
    const prev = analyseMonth(previousMonth(key));

    setText("anMonthTitle", monthLabel(key));
    setText("anSales", money(a.sales));
    setText("anExpenses", money(a.expenses));
    setText("anProfit", money(a.profit));
    setText("anGst", money(a.gst));
    setText("anNewCustomers", a.newCustomers);
    setText("anInvoices", a.invoicesIssued);
    $("anProfit").style.color = a.profit < 0 ? "var(--red)" : "";

    $("anSalesTrend").innerHTML = trendHTML(a.sales, prev.sales, true);
    $("anExpensesTrend").innerHTML = trendHTML(a.expenses, prev.expenses, false);
    $("anProfitTrend").innerHTML = trendHTML(a.profit, prev.profit, true);

    const months = window.innerWidth < 640 ? 6 : 12;
    setText("trendTitle", "Income and expenses, last " + months + " months");
    renderTrendChart("trendChart", key, months);

    $("anTopCustomers").innerHTML = a.topCustomers.map((c) =>
        `<tr><td>${esc(c.name)}</td><td class="num">${money(c.total)}</td></tr>`).join("");
    toggle("anTopCustomersEmpty", a.topCustomers.length === 0);

    $("anTopProducts").innerHTML = a.topProducts.map((p) =>
        `<tr><td>${esc(p.name)}</td><td class="num">${p.qty}</td><td class="num">${money(p.total)}</td></tr>`).join("");
    toggle("anTopProductsEmpty", a.topProducts.length === 0);

    $("anExpenseBars").innerHTML = hbarsHTML(a.expenseCategories, "No expenses recorded this month.");

    const unpaid = data.invoices.filter((i) => i.status === "Unpaid");
    const overdue = data.invoices.filter(isOverdue);
    const low = data.products.filter((p) => p.stock <= p.reorder);
    $("anOutstanding").innerHTML = `
        <p class="report-line">Unpaid invoices <strong>${unpaid.length} (${money(invoiceUnpaidTotal())})</strong></p>
        <p class="report-line">Overdue invoices <strong>${overdue.length} (${money(round2(overdue.reduce((s, i) => s + i.total, 0)))})</strong></p>
        <p class="report-line">Pending orders <strong>${data.orders.filter((o) => o.status === "Pending").length} (${money(pendingTotal())})</strong></p>
        <p class="report-line">Low or out of stock <strong>${low.length} product(s)</strong></p>`;
}

/* ---------- PDF writer (no libraries) ----------
   Makes a real PDF file in the browser using the built-in Helvetica font.
   English letters and numbers only; the rupee sign is written as "Rs.". */
const HELV_W = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
const HELV_BOLD_W = [278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611, 975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556, 333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584];

class PdfDoc {
    constructor(title, footerLabel) {
        this.W = 595.28;
        this.H = 841.89;
        this.M = 40;
        this.title = title || "Report";
        this.footerLabel = footerLabel || "";
        this.pages = [];
        this.newPage();
    }

    newPage() {
        this.ops = [];
        this.pages.push(this.ops);
        this.y = this.M;
    }

    get contentWidth() { return this.W - this.M * 2; }

    static clean(value) {
        return String(value === undefined || value === null ? "" : value)
            .replace(/₹/g, "Rs.")
            .normalize("NFKD")
            .replace(/[\u0300-\u036f]/g, "")
            .replace(/[^\x20-\x7E]/g, "?");
    }

    static escape(value) {
        return PdfDoc.clean(value).replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
    }

    width(value, size, bold) {
        const table = bold ? HELV_BOLD_W : HELV_W;
        let total = 0;
        const text = PdfDoc.clean(value);
        for (let i = 0; i < text.length; i++) total += table[text.charCodeAt(i) - 32] || 556;
        return (total * size) / 1000;
    }

    wrap(value, maxWidth, size, bold) {
        const words = PdfDoc.clean(value).split(/\s+/).filter(Boolean);
        const lines = [];
        let line = "";
        words.forEach((word) => {
            const test = line ? line + " " + word : word;
            if (this.width(test, size, bold) <= maxWidth) line = test;
            else { if (line) lines.push(line); line = word; }
        });
        if (line) lines.push(line);
        return lines;
    }

    fit(value, maxWidth, size, bold) {
        let text = PdfDoc.clean(value);
        if (this.width(text, size, bold) <= maxWidth) return text;
        while (text.length > 1 && this.width(text + "..", size, bold) > maxWidth) text = text.slice(0, -1);
        return text + "..";
    }

    rgb(hex) {
        const n = parseInt(hex.slice(1), 16);
        return [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => (v / 255).toFixed(3)).join(" ");
    }

    text(value, x, y, o) {
        const opt = Object.assign({ size: 10, bold: false, align: "left", color: "#1e2638" }, o || {});
        let px = x;
        const w = this.width(value, opt.size, opt.bold);
        if (opt.align === "right") px = x - w;
        else if (opt.align === "center") px = x - w / 2;
        this.ops.push(`BT /F${opt.bold ? 2 : 1} ${opt.size} Tf ${this.rgb(opt.color)} rg ${px.toFixed(2)} ${(this.H - y).toFixed(2)} Td (${PdfDoc.escape(value)}) Tj ET`);
    }

    rect(x, y, w, h, fill) {
        this.ops.push(`${this.rgb(fill)} rg ${x.toFixed(2)} ${(this.H - y - h).toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re f`);
    }

    line(x1, y1, x2, y2, color, width) {
        this.ops.push(`${this.rgb(color || "#dde2ec")} RG ${width || 0.6} w ${x1.toFixed(2)} ${(this.H - y1).toFixed(2)} m ${x2.toFixed(2)} ${(this.H - y2).toFixed(2)} l S`);
    }

    ensure(height) {
        if (this.y + height > this.H - 54) {
            this.newPage();
            return true;
        }
        return false;
    }

    header(business, title, subtitle) {
        this.rect(0, 0, this.W, 74, "#17203a");
        this.text("ROE AI", this.M, 38, { size: 20, bold: true, color: "#ffffff" });
        this.text(business, this.W - this.M, 36, { size: 11, bold: true, color: "#ffffff", align: "right" });
        this.text("Generated " + formatDate(todayStr()), this.W - this.M, 52, { size: 9, color: "#b9c4de", align: "right" });
        this.text(title, this.M, 108, { size: 20, bold: true });
        if (subtitle) this.text(subtitle, this.M, 126, { size: 11, color: "#6a7389" });
        this.y = 148;
    }

    section(title) {
        this.ensure(60);
        this.y += 10;
        this.text(title, this.M, this.y + 10, { size: 12, bold: true, color: "#0a7366" });
        this.line(this.M, this.y + 17, this.W - this.M, this.y + 17, "#0d8f7f", 1);
        this.y += 28;
    }

    note(value) {
        this.ensure(20);
        this.text(value, this.M, this.y + 8, { size: 9, color: "#6a7389" });
        this.y += 18;
    }

    kpis(items) {
        const perRow = 3;
        const gap = 10;
        const boxW = (this.contentWidth - gap * (perRow - 1)) / perRow;
        const boxH = 48;

        for (let i = 0; i < items.length; i += perRow) {
            this.ensure(boxH + gap);
            items.slice(i, i + perRow).forEach((item, col) => {
                const x = this.M + col * (boxW + gap);
                this.rect(x, this.y, boxW, boxH, "#f3f5f9");
                this.text(item[0], x + 10, this.y + 17, { size: 8.5, color: "#6a7389" });
                this.text(item[1], x + 10, this.y + 37, { size: 14, bold: true });
            });
            this.y += boxH + gap;
        }
    }

    table(columns, rows, options) {
        const opt = Object.assign({ totals: null, emptyText: "No records." }, options || {});
        const rowH = 18;
        const pad = 5;
        const total = columns.reduce((s, c) => s + c.w, 0);
        const widths = columns.map((c) => (c.w / total) * this.contentWidth);

        const drawHeader = () => {
            this.rect(this.M, this.y, this.contentWidth, rowH, "#17203a");
            let x = this.M;
            columns.forEach((c, i) => {
                const align = c.align === "right" ? "right" : "left";
                const px = align === "right" ? x + widths[i] - pad : x + pad;
                this.text(this.fit(c.label, widths[i] - pad * 2, 8.5, true), px, this.y + 12.5, { size: 8.5, bold: true, color: "#ffffff", align });
                x += widths[i];
            });
            this.y += rowH;
        };

        const drawRow = (cells, index, bold) => {
            if (index % 2 === 1 && !bold) this.rect(this.M, this.y, this.contentWidth, rowH, "#f8f9fc");
            let x = this.M;
            cells.forEach((cell, i) => {
                const align = columns[i].align === "right" ? "right" : "left";
                const px = align === "right" ? x + widths[i] - pad : x + pad;
                this.text(this.fit(cell, widths[i] - pad * 2, 8.5, bold), px, this.y + 12.5, { size: 8.5, bold, align });
                x += widths[i];
            });
            this.line(this.M, this.y + rowH, this.W - this.M, this.y + rowH, "#e6e9f1", 0.5);
            this.y += rowH;
        };

        this.ensure(rowH * 3);
        drawHeader();

        if (rows.length === 0) {
            this.text(opt.emptyText, this.M + pad, this.y + 13, { size: 9, color: "#6a7389" });
            this.y += rowH + 4;
            return;
        }

        rows.forEach((row, index) => {
            if (this.ensure(rowH * 2)) drawHeader();
            drawRow(row, index, false);
        });

        if (opt.totals) {
            this.ensure(rowH * 2);
            this.line(this.M, this.y, this.W - this.M, this.y, "#17203a", 1);
            drawRow(opt.totals, 0, true);
        }
        this.y += 6;
    }

    barChart(points) {
        const height = 150;
        const labelH = 16;
        this.ensure(height + labelH + 30);

        const x0 = this.M + 40;
        const plotW = this.contentWidth - 40;
        const top = niceMax(Math.max.apply(null, points.map((p) => Math.max(p.income, p.expenses)).concat([0])));
        const y0 = this.y + 6;

        for (let i = 0; i <= 4; i++) {
            const gy = y0 + height - (height / 4) * i;
            this.line(x0, gy, x0 + plotW, gy, "#e6e9f1", 0.5);
            this.text(compactMoney((top / 4) * i), x0 - 6, gy + 3, { size: 7.5, color: "#6a7389", align: "right" });
        }

        const group = plotW / points.length;
        const barW = Math.min(14, group * 0.34);

        points.forEach((p, idx) => {
            const cx = x0 + group * idx + group / 2;
            const ih = (p.income / top) * height;
            const eh = (p.expenses / top) * height;
            if (ih > 0) this.rect(cx - barW - 0.5, y0 + height - ih, barW, ih, "#0d8f7f");
            if (eh > 0) this.rect(cx + 0.5, y0 + height - eh, barW, eh, "#d98a2b");
            this.text(p.label, cx, y0 + height + 12, { size: 7.5, color: "#6a7389", align: "center" });
        });

        this.rect(x0, y0 + height + labelH + 4, 8, 8, "#0d8f7f");
        this.text("Income", x0 + 12, y0 + height + labelH + 11, { size: 8 });
        this.rect(x0 + 62, y0 + height + labelH + 4, 8, 8, "#d98a2b");
        this.text("Expenses", x0 + 74, y0 + height + labelH + 11, { size: 8 });
        this.y = y0 + height + labelH + 26;
    }

    build() {
        const count = this.pages.length;

        this.pages.forEach((ops, i) => {
            ops.push(`${this.rgb("#dde2ec")} RG 0.5 w ${this.M} 40 m ${this.W - this.M} 40 l S`);
            ops.push(`BT /F1 8 Tf ${this.rgb("#6a7389")} rg ${this.M} 28 Td (${PdfDoc.escape(this.footerLabel)}) Tj ET`);
            const label = "Page " + (i + 1) + " of " + count;
            ops.push(`BT /F1 8 Tf ${this.rgb("#6a7389")} rg ${(this.W - this.M - this.width(label, 8, false)).toFixed(2)} 28 Td (${label}) Tj ET`);
        });

        const objects = [];
        const kids = this.pages.map((_, i) => (5 + i * 2) + " 0 R").join(" ");
        objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
        objects[2] = `<< /Type /Pages /Kids [${kids}] /Count ${count} >>`;
        objects[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>";
        objects[4] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>";

        this.pages.forEach((ops, i) => {
            const content = ops.join("\n");
            objects[5 + i * 2] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${this.W} ${this.H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${6 + i * 2} 0 R >>`;
            objects[6 + i * 2] = `<< /Length ${content.length} >>\nstream\n${content}\nendstream`;
        });

        const infoId = objects.length;
        objects[infoId] = `<< /Title (${PdfDoc.escape(this.title)}) /Producer (ROE AI) >>`;

        let out = "%PDF-1.4\n";
        const offsets = [];
        for (let k = 1; k < objects.length; k++) {
            offsets[k] = out.length;
            out += k + " 0 obj\n" + objects[k] + "\nendobj\n";
        }
        const xref = out.length;
        out += "xref\n0 " + objects.length + "\n0000000000 65535 f \n";
        for (let k = 1; k < objects.length; k++) out += String(offsets[k]).padStart(10, "0") + " 00000 n \n";
        out += "trailer\n<< /Size " + objects.length + " /Root 1 0 R /Info " + infoId + " 0 R >>\nstartxref\n" + xref + "\n%%EOF";
        return out;
    }

    download(filename) {
        const blob = new Blob([this.build()], { type: "application/pdf" });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = filename;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 2000);
    }
}

function newReport(title, subtitle) {
    const doc = new PdfDoc(currentUser.business + " - " + title, currentUser.business + "  |  ROE AI");
    doc.header(currentUser.business, title, subtitle);
    return doc;
}

function buildMonthlyPdf(key) {
    const a = analyseMonth(key);
    const prev = analyseMonth(previousMonth(key));
    const doc = newReport("Monthly report", monthLabel(key));

    doc.kpis([
        ["Sales (before GST)", money(a.sales)],
        ["Other income", money(a.otherIncome)],
        ["Expenses", money(a.expenses)],
        ["Net profit", money(a.profit)],
        ["GST collected", money(a.gst)],
        ["New customers", String(a.newCustomers)]
    ]);

    doc.section("Compared with " + monthLabel(previousMonth(key)));
    doc.table(
        [{ label: "Measure", w: 4 }, { label: "This month", w: 2, align: "right" }, { label: "Last month", w: 2, align: "right" }, { label: "Change", w: 1.4, align: "right" }],
        [
            ["Sales", money(a.sales), money(prev.sales), changeText(a.sales, prev.sales)],
            ["Other income", money(a.otherIncome), money(prev.otherIncome), changeText(a.otherIncome, prev.otherIncome)],
            ["Expenses", money(a.expenses), money(prev.expenses), changeText(a.expenses, prev.expenses)],
            ["Net profit", money(a.profit), money(prev.profit), changeText(a.profit, prev.profit)],
            ["GST collected", money(a.gst), money(prev.gst), changeText(a.gst, prev.gst)]
        ]
    );

    doc.section("Income and expenses, last 12 months");
    doc.barChart(trendFor(key, 12));

    doc.section("Top customers");
    doc.table([{ label: "Customer", w: 4 }, { label: "Sales", w: 2, align: "right" }],
        a.topCustomers.map((c) => [c.name, money(c.total)]), { emptyText: "No paid sales this month." });

    doc.section("Top products");
    doc.table([{ label: "Product", w: 4 }, { label: "Qty", w: 1, align: "right" }, { label: "Sales", w: 2, align: "right" }],
        a.topProducts.map((p) => [p.name, String(p.qty), money(p.total)]), { emptyText: "No paid sales this month." });

    doc.section("Expenses by category");
    doc.table([{ label: "Category", w: 4 }, { label: "Amount", w: 2, align: "right" }, { label: "Share", w: 1, align: "right" }],
        a.expenseCategories.map((c) => [c.name, money(c.total), a.expenses ? Math.round((c.total / a.expenses) * 100) + "%" : "-"]),
        { emptyText: "No expenses this month." });

    doc.note("Sales = paid orders + paid invoices before GST. Profit = sales + other income - expenses.");
    return doc;
}

function buildSalesPdf(key) {
    const inMonth = (d) => (d || "").slice(0, 7) === key;
    const orders = data.orders.filter((o) => inMonth(o.date));
    const invoices = data.invoices.filter((i) => inMonth(i.date));
    const doc = newReport("Sales and invoices report", monthLabel(key));

    doc.section("Orders");
    doc.table(
        [{ label: "Order", w: 1.5 }, { label: "Customer", w: 3 }, { label: "Product", w: 3 }, { label: "Qty", w: 1, align: "right" }, { label: "Total", w: 2, align: "right" }, { label: "Status", w: 1.6 }, { label: "Date", w: 2 }],
        orders.map((o) => [o.id, o.customerName, o.product, String(o.quantity), money(o.total), o.status, o.date]),
        { emptyText: "No orders this month.", totals: ["", "", "Paid orders total", "", money(round2(orders.filter((o) => o.status === "Paid").reduce((s, o) => s + o.total, 0))), "", ""] }
    );

    doc.section("Invoices");
    doc.table(
        [{ label: "Invoice", w: 1.6 }, { label: "Customer", w: 3 }, { label: "Date", w: 2 }, { label: "Status", w: 1.6 }, { label: "Subtotal", w: 2, align: "right" }, { label: "GST", w: 1.6, align: "right" }, { label: "Total", w: 2, align: "right" }],
        invoices.map((i) => [i.id, i.customerName, i.date, invoiceDisplayStatus(i), money(i.subtotal - i.discount), money(i.tax), money(i.total)]),
        { emptyText: "No invoices this month.", totals: ["", "", "", "Paid total", "", "", money(round2(invoices.filter((i) => i.status === "Paid").reduce((s, i) => s + i.total, 0)))] }
    );
    return doc;
}

function buildPurchasesPdf(key) {
    const list = data.purchases.filter((p) => (p.date || "").slice(0, 7) === key);
    const active = list.filter((p) => p.status !== "Cancelled");
    const doc = newReport("Purchases report", monthLabel(key));

    doc.kpis([
        ["Purchases this month", String(active.length)],
        ["Total bought", money(round2(active.reduce((s, p) => s + p.total, 0)))],
        ["Still owed (all time)", money(payableTotal())]
    ]);

    doc.section("Purchases");
    doc.table(
        [{ label: "Purchase", w: 1.6 }, { label: "Supplier", w: 3.5 }, { label: "Date", w: 2 }, { label: "Items", w: 1, align: "right" }, { label: "Status", w: 1.6 }, { label: "Total", w: 2, align: "right" }],
        list.map((p) => [p.id, p.supplierName, p.date, String(p.items.length), p.status, money(p.total)]),
        { emptyText: "No purchases this month.", totals: ["", "", "", "", "Total (not cancelled)", money(round2(active.reduce((s, p) => s + p.total, 0)))] }
    );

    const owed = {};
    data.purchases.filter((p) => p.status === "Unpaid").forEach((p) => { owed[p.supplierName] = (owed[p.supplierName] || 0) + p.total; });
    doc.section("Owed to suppliers");
    doc.table([{ label: "Supplier", w: 5 }, { label: "Amount owed", w: 2, align: "right" }],
        Object.entries(owed).map(([name, total]) => [name, money(round2(total))]), { emptyText: "You do not owe any supplier." });
    return doc;
}

function buildInventoryPdf() {
    const doc = newReport("Inventory report", "Stock as on " + formatDate(todayStr()));
    const cost = stockValueAtCost();
    const retail = round2(data.products.reduce((s, p) => s + p.price * p.stock, 0));

    doc.kpis([
        ["Products", String(data.products.length)],
        ["Stock value (at cost)", money(cost)],
        ["Stock value (at selling price)", money(retail)]
    ]);

    doc.section("All products");
    doc.table(
        [{ label: "Product", w: 3.5 }, { label: "SKU", w: 1.8 }, { label: "Category", w: 2 }, { label: "Cost", w: 1.6, align: "right" }, { label: "Price", w: 1.6, align: "right" }, { label: "Stock", w: 1.2, align: "right" }, { label: "Status", w: 1.8 }],
        data.products.map((p) => [p.name, p.sku || "-", p.category || "-", money(p.cost), money(p.price), String(p.stock), stockState(p).label]),
        { emptyText: "No products yet." }
    );

    const low = data.products.filter((p) => p.stock <= p.reorder);
    doc.section("Needs restocking");
    doc.table([{ label: "Product", w: 4 }, { label: "In stock", w: 1.5, align: "right" }, { label: "Alert level", w: 1.5, align: "right" }],
        low.map((p) => [p.name, String(p.stock), String(p.reorder)]), { emptyText: "All products are above their alert level." });
    return doc;
}

function buildFinancePdf(key) {
    const rows = data.finance.filter((t) => (t.date || "").slice(0, 7) === key).sort((a, b) => a.date.localeCompare(b.date));
    const totals = financeTotals(rows);
    const doc = newReport("Finance statement", monthLabel(key));

    doc.kpis([["Income", money(totals.income)], ["Expenses", money(totals.expenses)], ["Net", money(totals.profit)]]);
    doc.section("Transactions");
    doc.table(
        [{ label: "Date", w: 2 }, { label: "Title", w: 4 }, { label: "Category", w: 2 }, { label: "Type", w: 1.5 }, { label: "Amount", w: 2, align: "right" }],
        rows.map((t) => [t.date, t.title, t.category, t.type, money(t.amount)]),
        { emptyText: "No transactions this month.", totals: ["", "Net (income - expenses)", "", "", money(totals.profit)] }
    );
    return doc;
}

function buildPayrollPdf() {
    const doc = newReport("Employee and payroll report", "As on " + formatDate(todayStr()));
    const payroll = round2(data.employees.reduce((s, e) => s + e.salary, 0));

    doc.kpis([["Employees", String(data.employees.length)], ["Monthly payroll", money(payroll)], ["On leave today", String(data.employees.filter((e) => onLeaveToday(e.id)).length)]]);
    doc.section("Employees");
    doc.table(
        [{ label: "Name", w: 3 }, { label: "Role", w: 2.5 }, { label: "Email", w: 3.5 }, { label: "Phone", w: 2 }, { label: "Salary", w: 2, align: "right" }],
        data.employees.map((e) => [e.name, e.role, e.email, e.phone || "-", money(e.salary)]),
        { emptyText: "No employees yet.", totals: ["Total", "", "", "", money(payroll)] }
    );
    return doc;
}

function buildInvoicePdf(invoice) {
    const seller = invoice.seller || { name: currentUser.business, gstin: "", address: "", phone: "", state: "", payment: "" };
    const sellerName = seller.name || currentUser.business;
    const doc = new PdfDoc(invoice.id, sellerName + "  |  ROE AI");
    doc.header(sellerName, "Tax invoice " + invoice.id, "Status: " + invoiceDisplayStatus(invoice));

    const colW = 250;
    const left = [];
    if (seller.gstin) left.push("GSTIN: " + seller.gstin);
    doc.wrap(seller.address || "", colW, 9, false).forEach((l) => left.push(l));
    if (seller.phone) left.push("Phone: " + seller.phone);
    if (seller.state) left.push("State: " + seller.state);

    const right = ["Date: " + formatDate(invoice.date)];
    if (invoice.dueDate) right.push("Due: " + formatDate(invoice.dueDate));
    right.push("Payment: " + invoice.payment);
    if (invoice.placeOfSupply) right.push("Place of supply: " + invoice.placeOfSupply);

    const top = doc.y;
    doc.text("Sold by", doc.M, top + 8, { size: 8.5, color: "#6a7389" });
    left.forEach((line, i) => doc.text(line, doc.M, top + 22 + i * 12, { size: 9 }));
    right.forEach((line, i) => doc.text(line, doc.W - doc.M, top + 8 + i * 12, { size: 9, align: "right" }));
    doc.y = top + 30 + Math.max(left.length, right.length) * 12;

    const billTop = doc.y;
    const bill = [];
    if (invoice.customerGstin) bill.push("GSTIN: " + invoice.customerGstin);
    doc.wrap(invoice.customerAddress || "", colW, 9, false).forEach((l) => bill.push(l));
    doc.text("Billed to", doc.M, billTop + 8, { size: 8.5, color: "#6a7389" });
    doc.text(invoice.customerName, doc.M, billTop + 24, { size: 12, bold: true });
    bill.forEach((line, i) => doc.text(line, doc.M, billTop + 38 + i * 12, { size: 9 }));
    doc.y = billTop + 46 + bill.length * 12;

    doc.table(
        [{ label: "#", w: 0.6 }, { label: "Description", w: 4 }, { label: "HSN/SAC", w: 1.5 }, { label: "Qty", w: 0.9, align: "right" }, { label: "Price", w: 1.7, align: "right" }, { label: "Amount", w: 1.9, align: "right" }],
        invoice.items.map((it, n) => [String(n + 1), it.desc, it.hsn || "", String(it.qty), money(it.price), money(round2(it.qty * it.price))])
    );

    const right2 = doc.W - doc.M;
    const leftX = right2 - 220;
    const totals = [["Subtotal", money(invoice.subtotal)]];
    if (invoice.discount) totals.push(["Discount", "- " + money(invoice.discount)]);
    invoiceTaxRows(invoice).forEach((r) => totals.push([r[0], money(r[1])]));

    doc.ensure(totals.length * 17 + 110);
    totals.forEach((r) => {
        doc.text(r[0], leftX, doc.y + 10, { size: 9.5 });
        doc.text(r[1], right2, doc.y + 10, { size: 9.5, align: "right" });
        doc.y += 17;
    });
    doc.line(leftX, doc.y + 4, right2, doc.y + 4, "#17203a", 1);
    doc.text("Total", leftX, doc.y + 20, { size: 12, bold: true });
    doc.text(money(invoice.total), right2, doc.y + 20, { size: 12, bold: true, align: "right" });
    doc.y += 38;

    doc.wrap("Amount in words: " + amountInWords(invoice.total), doc.contentWidth, 9, true).forEach((line) => {
        doc.ensure(16);
        doc.text(line, doc.M, doc.y + 10, { size: 9, bold: true });
        doc.y += 13;
    });

    const extra = [];
    if (seller.payment) {
        extra.push("Payment details");
        seller.payment.split(/\r?\n/).forEach((l) => doc.wrap(l, doc.contentWidth, 9, false).forEach((w) => extra.push(w)));
    }
    if (invoice.notes) {
        extra.push("");
        invoice.notes.split(/\r?\n/).forEach((l) => doc.wrap(l, doc.contentWidth, 9, false).forEach((w) => extra.push(w)));
    }
    extra.forEach((line, i) => {
        doc.ensure(16);
        doc.text(line, doc.M, doc.y + 12, { size: 9, bold: i === 0 && seller.payment ? true : false, color: i === 0 && seller.payment ? "#1e2638" : "#6a7389" });
        doc.y += 12;
    });

    doc.ensure(30);
    doc.text("Thank you for your business. This is a computer generated invoice.", doc.M, doc.y + 24, { size: 9, color: "#6a7389" });
    return doc;
}

function downloadReport(type) {
    const key = selectedMonth();
    const stamp = key;

    if (type === "monthly") buildMonthlyPdf(key).download("monthly-report-" + stamp + ".pdf");
    else if (type === "sales") buildSalesPdf(key).download("sales-report-" + stamp + ".pdf");
    else if (type === "purchases") buildPurchasesPdf(key).download("purchases-report-" + stamp + ".pdf");
    else if (type === "finance") buildFinancePdf(key).download("finance-statement-" + stamp + ".pdf");
    else if (type === "inventory") buildInventoryPdf().download("inventory-report-" + todayStr() + ".pdf");
    else if (type === "payroll") buildPayrollPdf().download("payroll-report-" + todayStr() + ".pdf");
}

/* =====================================================
   REPORTS
   ===================================================== */
function pendingTotal() {
    return round2(data.orders
        .filter((o) => o.status === "Pending")
        .reduce((sum, o) => sum + o.total, 0));
}

function renderReports() {
    setText("repCustomers", data.customers.length);
    setText("repOrders", data.orders.length);
    setText("repSales", money(paidTotal()));
    setText("repPending", money(pendingTotal()));
    setText("repEmployees", data.employees.length);
    setText("repPayroll", money(data.employees.reduce((s, e) => s + e.salary, 0)));
    setText("repProfit", money(financeTotals(data.finance).profit));
    setText("repInvoicePaid", money(invoicePaidTotal()));
    setText("repInvoiceUnpaid", money(invoiceUnpaidTotal()));
    setText("repProducts", data.products.length);
    setText("repStockValue", money(stockValueAtCost()));
    renderAnalysis();
}

function csvCell(value) {
    let text = String(value ?? "");
    // Prevent spreadsheet formula injection
    if (/^[=+\-@]/.test(text)) text = "'" + text;
    return '"' + text.replace(/"/g, '""') + '"';
}

function exportCSV(type) {
    const tables = {
        customers: {
            header: ["Name", "Email", "Phone", "Company", "Type", "Status", "Address", "Created"],
            rows: data.customers.map((c) => [c.name, c.email, c.phone, c.company, c.type, c.status, c.address, c.createdAt])
        },
        orders: {
            header: ["Order ID", "Customer", "Product", "Quantity", "Price", "Total", "Status", "Date", "Notes"],
            rows: data.orders.map((o) => [o.id, o.customerName, o.product, o.quantity, o.price, o.total, o.status, o.date, o.notes])
        },
        employees: {
            header: ["Name", "Email", "Phone", "Role", "Monthly Salary"],
            rows: data.employees.map((e) => [e.name, e.email, e.phone, e.role, e.salary])
        },
        purchases: {
            header: ["Purchase", "Supplier", "Date", "Status", "Total", "Notes"],
            rows: data.purchases.map((p) => [p.id, p.supplierName, p.date, p.status, p.total, p.notes])
        },
        suppliers: {
            header: ["Name", "Phone", "Email", "GSTIN", "Address"],
            rows: data.suppliers.map((x) => [x.name, x.phone, x.email, x.gstin, x.address])
        },
        products: {
            header: ["Name", "SKU", "Category", "Cost", "Price", "Stock", "Low stock alert"],
            rows: data.products.map((p) => [p.name, p.sku, p.category, p.cost, p.price, p.stock, p.reorder])
        },
        invoices: {
            header: ["Invoice", "Customer", "Date", "Due", "Payment", "Status", "Subtotal", "Discount", "GST %", "GST", "Total"],
            rows: data.invoices.map((i) => [i.id, i.customerName, i.date, i.dueDate, i.payment, i.status, i.subtotal, i.discount, i.taxRate, i.tax, i.total])
        },
        finance: {
            header: ["Date", "Title", "Category", "Type", "Amount", "Notes"],
            rows: data.finance.map((t) => [t.date, t.title, t.category, t.type, t.amount, t.notes])
        }
    };

    const table = tables[type];
    if (!table) return;
    if (table.rows.length === 0) return alert("There is no " + type + " data to export yet.");

    const csv = [table.header].concat(table.rows)
        .map((row) => row.map(csvCell).join(","))
        .join("\r\n");

    const blob = new Blob(["\ufeff" + csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "roe-ai-" + type + "-" + todayStr() + ".csv";
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
}

/* =====================================================
   SETTINGS
   ===================================================== */
function renderSettings() {
    const active = (document.activeElement && document.activeElement.id) || "";
    if (active === "settingsName" || active === "settingsBusiness" || active.startsWith("biz")) return;

    $("settingsName").value = currentUser.name;
    $("settingsBusiness").value = currentUser.business;

    const biz = data.settings || {};
    $("bizGstin").value = biz.gstin || "";
    $("bizPhone").value = biz.phone || "";
    $("bizState").value = biz.state || "";
    $("bizAddress").value = biz.address || "";
    $("bizPayment").value = biz.payment || "";
}

function saveBusinessDetails(event) {
    event.preventDefault();

    const gstin = $("bizGstin").value.trim().toUpperCase();
    if (gstin && !isValidGstin(gstin)) return alert("That GSTIN does not look right. It has 15 characters, for example 27ABCDE1234F1Z5.");

    data.settings = {
        gstin,
        phone: $("bizPhone").value.trim(),
        state: $("bizState").value,
        address: $("bizAddress").value.trim(),
        payment: $("bizPayment").value.trim()
    };
    saveData();
    alert("Business details saved. They will appear on new invoices.");
}

async function handleDeleteAccount(event) {
    event.preventDefault();
    const password = $("deleteAccountPw").value;

    if (!confirm("This permanently deletes your account and all your business data. This cannot be undone. Continue?")) return;

    try {
        await api("DELETE", "/api/me", { password });
        resetSessionState();
        $("deleteAccountForm").reset();
        setMessage("deleteAccountMessage", "");
        showLanding();
        alert("Your account has been deleted.");
    } catch (err) {
        setMessage("deleteAccountMessage", err.message);
    }
}

async function saveSettings(event) {
    event.preventDefault();

    const name = $("settingsName").value.trim();
    const business = $("settingsBusiness").value.trim();
    if (!name || !business) return alert("Name and business name cannot be empty.");

    try {
        const res = await api("PUT", "/api/me/profile", { name, business });
        currentUser = res.user;
        updateProfile();
        alert("Profile updated.");
    } catch (err) {
        alert(err.message);
    }
}

async function handleSettingsPassword(event) {
    event.preventDefault();

    const current = $("settingsCurrentPw").value;
    const next = $("settingsNewPw").value;
    const confirmation = $("settingsConfirmPw").value;
    if (next !== confirmation) return setMessage("settingsPwMessage", "New passwords do not match.");

    try {
        const res = await api("POST", "/api/me/password", { current, next });
        currentUser = res.user;
        $("settingsPwForm").reset();
        setMessage("settingsPwMessage", "Password updated.", true);
        renderBanner();
    } catch (err) {
        setMessage("settingsPwMessage", err.message);
    }
}

function exportBackup() {
    const payload = { exportedAt: new Date().toISOString(), business: currentUser.business, data };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "roe-ai-backup-" + todayStr() + ".json";
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function clearWorkspaceData() {
    if (!confirm("Delete ALL customers, orders, employees, products, invoices and finance records? This cannot be undone.")) return;
    data = defaultData();
    saveData();
    resetForms();
    renderAll();
    alert("Workspace data deleted.");
}

/* =====================================================
   AI ASSISTANT (rule-based, uses your saved data)
   ===================================================== */
function addChatMessage(text, who) {
    const box = $("chatBox");
    const msg = document.createElement("div");
    msg.className = "msg " + who;
    msg.textContent = text;
    box.appendChild(msg);
    box.scrollTop = box.scrollHeight;
    return msg;
}

function topCustomer() {
    const totals = {};
    data.orders.filter((o) => o.status === "Paid").forEach((o) => {
        totals[o.customerName] = (totals[o.customerName] || 0) + o.total;
    });
    const sorted = Object.entries(totals).sort((a, b) => b[1] - a[1]);
    return sorted.length ? { name: sorted[0][0], total: round2(sorted[0][1]) } : null;
}

function answerQuestion(text) {
    const q = text.toLowerCase();
    const month = todayStr().slice(0, 7);

    if (/stock|inventory|product|reorder/.test(q)) {
        const low = data.products.filter((p) => p.stock <= p.reorder);
        if (data.products.length === 0) return "You have no products yet. Add them in Inventory.";
        return "You have " + data.products.length + " product(s) worth " + money(stockValueAtCost()) + " at cost." +
            (low.length
                ? "\nNeeds restocking: " + low.map((p) => p.name + " (" + p.stock + " left)").join(", ") + "."
                : "\nAll products are above their low stock level.");
    }

    if (/supplier|purchase|owe|payable/.test(q)) {
        const unpaid = data.purchases.filter((p) => p.status === "Unpaid");
        return "You have " + data.suppliers.length + " supplier(s). Unpaid purchases: " + unpaid.length +
            " worth " + money(payableTotal()) + ".";
    }

    if (/invoice|bill/.test(q)) {
        const overdue = data.invoices.filter(isOverdue).length;
        return "You have " + data.invoices.length + " invoice(s). Paid: " + money(invoicePaidTotal()) +
            ", unpaid: " + money(invoiceUnpaidTotal()) + ", overdue invoices: " + overdue + ".";
    }

    if (/pending|unpaid|due|outstanding/.test(q)) {
        const count = data.orders.filter((o) => o.status === "Pending").length;
        return count === 0
            ? "You have no pending payments. Nice work!"
            : "You have " + count + " pending order(s) worth " + money(pendingTotal()) +
              ". Open Sales & Orders and use \"Mark paid\" once payment arrives.";
    }

    if (/top customer|best customer|biggest customer/.test(q)) {
        const top = topCustomer();
        return top
            ? "Your top customer is " + top.name + " with " + money(top.total) + " in paid orders."
            : "There are no paid orders yet, so I can't rank customers.";
    }

    if (/month|profit|expense|income|finance|money|gst|analysis/.test(q)) {
        const a = analyseMonth(month);
        const prev = analyseMonth(previousMonth(month));
        return monthLabel(month) + ":\n" +
            "• Sales (before GST): " + money(a.sales) + " (" + changeText(a.sales, prev.sales) + " vs last month)\n" +
            "• Expenses: " + money(a.expenses) + " (" + changeText(a.expenses, prev.expenses) + ")\n" +
            "• Net profit: " + money(a.profit) + "\n" +
            "• GST collected: " + money(a.gst);
    }

    if (/employee|staff|payroll|attendance|salary|team/.test(q)) {
        const payroll = data.employees.reduce((s, e) => s + e.salary, 0);
        const leave = data.employees.filter((e) => onLeaveToday(e.id)).length;
        return "You have " + data.employees.length + " employee(s) with a monthly payroll of " + money(payroll) +
            ". " + leave + " on leave today.";
    }

    if (/customer|client/.test(q)) {
        const active = data.customers.filter((c) => c.status === "Active").length;
        return "You have " + data.customers.length + " customer(s): " + active + " active and " +
            (data.customers.length - active) + " inactive.";
    }

    if (/sale|revenue|order|sell/.test(q)) {
        return "You have " + data.orders.length + " order(s). Paid sales total " + money(paidTotal()) +
            " and " + money(pendingTotal()) + " is still pending.";
    }

    if (/summary|overview|doing|business|status/.test(q)) {
        const top = topCustomer();
        return "Business summary:\n" +
            "• Customers: " + data.customers.length + "\n" +
            "• Orders: " + data.orders.length + "\n" +
            "• Paid sales: " + money(paidTotal()) + "\n" +
            "• Pending payments: " + money(pendingTotal()) + "\n" +
            "• Paid / unpaid invoices: " + money(invoicePaidTotal()) + " / " + money(invoiceUnpaidTotal()) + "\n" +
            "• Products: " + data.products.length + " (" + data.products.filter((p) => p.stock <= p.reorder).length + " low or out of stock)\n" +
            "• Employees: " + data.employees.length + "\n" +
            "• Net profit (finance): " + money(financeTotals(data.finance).profit) +
            (top ? "\n• Top customer: " + top.name : "");
    }

    return "I can help with sales, pending payments, customers, employees, payroll and profit. Try \"Business summary\".";
}

/* =====================================================
   EVENT LISTENERS
   ===================================================== */
function bindEvents() {
    fillStateSelects();

    // Auth
    $("loginForm").addEventListener("submit", handleLogin);
    $("signupForm").addEventListener("submit", handleSignup);
    $("showSignupLink").addEventListener("click", (e) => { e.preventDefault(); showSignup(); });
    $("showLoginLink").addEventListener("click", (e) => { e.preventDefault(); showLogin(); });
    $("logoutBtn").addEventListener("click", logout);

    // Navigation
    $("sideNav").addEventListener("click", (e) => {
        const link = e.target.closest("a[data-section]");
        if (!link) return;
        e.preventDefault();
        openSection(link.dataset.section);
    });

    // Customers
    $("addCustomerBtn").addEventListener("click", () => openCustomerForm());
    $("cancelCustomerBtn").addEventListener("click", closeCustomerForm);
    $("customerForm").addEventListener("submit", saveCustomer);
    $("customerSearch").addEventListener("input", renderCustomers);
    $("statusFilter").addEventListener("change", renderCustomers);

    // Orders
    $("addOrderBtn").addEventListener("click", () => openOrderForm());
    $("cancelOrderBtn").addEventListener("click", closeOrderForm);
    $("orderForm").addEventListener("submit", saveOrder);
    $("orderQuantity").addEventListener("input", updateOrderTotal);
    $("orderPrice").addEventListener("input", updateOrderTotal);
    $("orderSearch").addEventListener("input", renderOrders);
    $("orderStatusFilter").addEventListener("change", renderOrders);

    // Employees
    $("addEmployeeBtn").addEventListener("click", () => openEmployeeForm());
    $("cancelEmployeeBtn").addEventListener("click", closeEmployeeForm);
    $("employeeForm").addEventListener("submit", saveEmployee);
    $("employeeSearch").addEventListener("input", renderEmployees);
    $("leaveForm").addEventListener("submit", saveLeave);

    // Finance
    $("financeForm").addEventListener("submit", saveTransaction);
    $("financeSearch").addEventListener("input", renderFinance);
    $("financeFilter").addEventListener("change", renderFinance);

    // Inventory
    $("addProductBtn").addEventListener("click", () => openProductForm());
    $("cancelProductBtn").addEventListener("click", closeProductForm);
    $("productForm").addEventListener("submit", saveProduct);
    $("productSearch").addEventListener("input", renderInventory);
    $("productFilter").addEventListener("change", renderInventory);

    // Billing
    $("addInvoiceBtn").addEventListener("click", openInvoiceForm);
    $("cancelInvoiceBtn").addEventListener("click", closeInvoiceForm);
    $("invoiceForm").addEventListener("submit", saveInvoice);
    $("addItemBtn").addEventListener("click", () => { addInvoiceItemRow(); updateInvoiceTotals(); });
    $("invoiceDiscount").addEventListener("input", updateInvoiceTotals);
    $("invoiceTax").addEventListener("change", updateInvoiceTotals);
    $("invoiceSearch").addEventListener("input", renderBilling);
    $("invoiceFilter").addEventListener("change", renderBilling);

    $("invoiceItems").addEventListener("input", updateInvoiceTotals);
    $("invoiceItems").addEventListener("change", (e) => {
        if (e.target.classList.contains("item-product")) {
            const row = e.target.closest(".item-row");
            const product = data.products.find((p) => p.id === e.target.value);
            if (product) {
                row.querySelector(".item-desc").value = product.name;
                row.querySelector(".item-price").value = product.price;
                row.querySelector(".item-hsn").value = product.hsn || "";
            }
        }
        updateInvoiceTotals();
    });
    $("invoiceItems").addEventListener("click", (e) => {
        if (!e.target.classList.contains("item-remove")) return;
        const rows = $("invoiceItems").querySelectorAll(".item-row");
        if (rows.length <= 1) return alert("An invoice needs at least one item.");
        e.target.closest(".item-row").remove();
        updateInvoiceTotals();
    });

    // Entrance page links (landing, login and signup)
    document.addEventListener("click", (e) => {
        if (e.target.closest("[data-signup]")) { e.preventDefault(); showSignup(); }
        else if (e.target.closest("[data-login]")) { e.preventDefault(); showLogin(); }
        else if (e.target.closest("[data-landing]")) { e.preventDefault(); showLanding(); }
    });

    // Subscription
    $("confirmPaymentBtn").addEventListener("click", confirmPayment);
    $("cancelCheckoutBtn").addEventListener("click", closeCheckout);
    $("subBannerBtn").addEventListener("click", () => {
        if ($("subBannerBtn").dataset.action === "resend") resendVerification();
        else openSection($("subBannerBtn").dataset.target || "subscription");
    });

    // Admin panel
    $("adminLogoutBtn").addEventListener("click", logout);
    $("adminSearch").addEventListener("input", renderAdmin);
    $("adminFilter").addEventListener("change", renderAdmin);
    $("adminPwForm").addEventListener("submit", handleAdminPassword);
    $("adminPage").addEventListener("click", (e) => {
        const btn = e.target.closest("[data-admin-action]");
        if (btn) adminAction(btn.dataset.adminAction, btn.dataset.id);
    });
    $("adminPage").addEventListener("change", (e) => {
        if (e.target.matches("[data-admin-plan]")) {
            adminCall("POST", "/api/admin/users/" + e.target.dataset.id + "/plan", { plan: e.target.value });
        }
    });

    // Forgot / reset password
    $("showForgotLink").addEventListener("click", (e) => { e.preventDefault(); showForgot(); });
    $("forgotForm").addEventListener("submit", handleForgot);
    $("resetForm").addEventListener("submit", handleReset);

    // Purchases and suppliers
    $("addPurchaseBtn").addEventListener("click", openPurchaseForm);
    $("cancelPurchaseBtn").addEventListener("click", closePurchaseForm);
    $("purchaseForm").addEventListener("submit", savePurchase);
    $("addPurchaseItemBtn").addEventListener("click", () => { addPurchaseItemRow(); updatePurchaseTotals(); });
    $("purchaseSearch").addEventListener("input", renderPurchases);
    $("purchaseFilter").addEventListener("change", renderPurchases);
    $("purchaseItems").addEventListener("input", updatePurchaseTotals);
    $("purchaseItems").addEventListener("change", (e) => {
        if (e.target.classList.contains("pitem-product")) {
            const row = e.target.closest(".item-row");
            const product = data.products.find((p) => p.id === e.target.value);
            if (product) {
                row.querySelector(".pitem-desc").value = product.name;
                row.querySelector(".pitem-cost").value = product.cost || "";
            }
        }
        updatePurchaseTotals();
    });
    $("purchaseItems").addEventListener("click", (e) => {
        if (!e.target.classList.contains("pitem-remove")) return;
        if ($("purchaseItems").querySelectorAll(".item-row").length <= 1) return alert("A purchase needs at least one item.");
        e.target.closest(".item-row").remove();
        updatePurchaseTotals();
    });
    $("addSupplierBtn").addEventListener("click", () => openSupplierForm());
    $("cancelSupplierBtn").addEventListener("click", closeSupplierForm);
    $("supplierForm").addEventListener("submit", saveSupplier);

    // Mobile menu
    $("menuBtn").addEventListener("click", () => $("dashboardPage").classList.toggle("nav-open"));
    $("navOverlay").addEventListener("click", () => $("dashboardPage").classList.remove("nav-open"));
    document.addEventListener("keydown", (e) => {
        if (e.key === "Escape") $("dashboardPage").classList.remove("nav-open");
    });

    // Redraw charts when the screen size changes (for example rotating a phone)
    let lastNarrow = window.innerWidth < 640;
    window.addEventListener("resize", () => {
        const narrow = window.innerWidth < 640;
        if (narrow !== lastNarrow && data && currentUser) {
            lastNarrow = narrow;
            renderAnalysis();
            renderDashboard();
        }
    });

    // Reports and PDF
    $("reportMonth").addEventListener("change", renderAnalysis);
    document.querySelectorAll("[data-pdf]").forEach((btn) => {
        btn.addEventListener("click", () => downloadReport(btn.dataset.pdf));
    });
    $("printReportBtn").addEventListener("click", () => window.print());

    // Place of supply follows the customer's state
    $("invoiceCustomer").addEventListener("change", () => {
        const customer = data.customers.find((c) => c.id === $("invoiceCustomer").value);
        $("invoiceState").value = (customer && customer.state) || (data.settings || {}).state || "";
        updateInvoiceTotals();
    });
    $("invoiceState").addEventListener("change", updateInvoiceTotals);

    // Settings
    $("bizForm").addEventListener("submit", saveBusinessDetails);
    $("deleteAccountForm").addEventListener("submit", handleDeleteAccount);
    $("settingsPwForm").addEventListener("submit", handleSettingsPassword);
    $("exportBackupBtn").addEventListener("click", exportBackup);

    // Keep data safe and fresh across tabs and devices
    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "hidden") flushSave();
        else syncFromServer();
    });
    window.addEventListener("pagehide", () => {
        if (dirty && data && currentUser) {
            const body = new Blob([JSON.stringify({ data, version: dataVersion })], { type: "application/json" });
            navigator.sendBeacon("/api/data", body);
        }
    });

    // Reports and settings
    // Reports and settings
    document.querySelectorAll("[data-export]").forEach((btn) => {
        btn.addEventListener("click", () => exportCSV(btn.dataset.export));
    });
    $("settingsForm").addEventListener("submit", saveSettings);
    $("clearDataBtn").addEventListener("click", clearWorkspaceData);

    // AI chat
    $("chatForm").addEventListener("submit", (e) => {
        e.preventDefault();
        handleChat($("chatInput").value);
        $("chatInput").value = "";
    });
    document.querySelectorAll("[data-prompt]").forEach((btn) => {
        btn.addEventListener("click", () => handleChat(btn.dataset.prompt));
    });

    // Table action buttons (event delegation)
    document.addEventListener("click", (e) => {
        const btn = e.target.closest("[data-action]");
        if (!btn || !data) return;

        const id = btn.dataset.id;

        switch (btn.dataset.action) {
            case "edit-customer": openCustomerForm(data.customers.find((c) => c.id === id)); break;
            case "delete-customer": deleteCustomer(id); break;
            case "edit-order": openOrderForm(data.orders.find((o) => o.id === id)); break;
            case "delete-order": deleteOrder(id); break;
            case "pay-order": markOrderPaid(id); break;
            case "edit-employee": openEmployeeForm(data.employees.find((emp) => emp.id === id)); break;
            case "delete-employee": deleteEmployee(id); break;
            case "attend": markAttendance(id, btn.dataset.status); break;
            case "delete-leave": deleteLeave(id); break;
            case "delete-transaction": deleteTransaction(id); break;
            case "edit-product": openProductForm(data.products.find((p) => p.id === id)); break;
            case "delete-product": deleteProduct(id); break;
            case "adjust-stock": adjustStock(id); break;
            case "print-invoice": printInvoice(id); break;
            case "wa-invoice": whatsappInvoice(id); break;
            case "edit-supplier": openSupplierForm(data.suppliers.find((x) => x.id === id)); break;
            case "delete-supplier": deleteSupplier(id); break;
            case "pay-purchase": markPurchasePaid(id); break;
            case "cancel-purchase": cancelPurchase(id); break;
            case "delete-purchase": deletePurchase(id); break;
            case "pdf-invoice": {
                const invoice = data.invoices.find((i) => i.id === id);
                if (invoice) buildInvoicePdf(invoice).download(invoice.id + ".pdf");
                break;
            }
            case "pay-invoice": markInvoicePaid(id); break;
            case "cancel-invoice": cancelInvoice(id); break;
            case "delete-invoice": deleteInvoice(id); break;
            case "select-plan": openCheckout(btn.dataset.plan); break;
        }
    });
}

/* =====================================================
   START APP
   ===================================================== */
document.addEventListener("DOMContentLoaded", async () => {
    bindEvents();
    renderLandingPlans();
    await loadConfig();
    renderLandingPlans();
    if (!checkResetHash()) {
        await checkVerifyHash();
        await restoreSession();
    }
});
