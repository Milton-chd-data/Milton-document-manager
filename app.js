const SUPABASE_URL = "https://yagfecxodwsmkwayqsbe.supabase.co";
const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_vGBjV-Gag4mgQyYElUrypQ_1D7FG-er";
const BUCKET = "documents";
const ADMIN_EMAIL = "sourav.miltonlifecare@gmail.com";
const MAX_FILE_SIZE = 50 * 1024 * 1024;

const $ = id => document.getElementById(id);
const db = window.supabase.createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY);

let currentUser = null;
let allDocuments = [];
let pendingUsers = [];
let sessionCheckInProgress = false;

const isAdmin = () =>
  (currentUser?.email || "").toLowerCase() === ADMIN_EMAIL;

const DRIVE_FUNCTION_URL = `${SUPABASE_URL}/functions/v1/google-drive-storage`;

async function driveRequest(action, { method = "GET", query = "", body = null } = {}) {
  const { data: sessionData, error: sessionError } = await db.auth.getSession();
  if (sessionError) throw sessionError;
  const accessToken = sessionData.session?.access_token;
  if (!accessToken) throw new Error("Your login session has expired. Please sign in again.");

  const response = await fetch(`${DRIVE_FUNCTION_URL}?action=${encodeURIComponent(action)}${query}`, {
    method,
    headers: {
      apikey: SUPABASE_PUBLISHABLE_KEY,
      Authorization: `Bearer ${accessToken}`,
      ...(body && !(body instanceof FormData) ? { "Content-Type": "application/json" } : {})
    },
    body: body instanceof FormData ? body : (body ? JSON.stringify(body) : undefined)
  });

  const contentType = response.headers.get("content-type") || "";
  if (!response.ok) {
    let detail = `Request failed (${response.status})`;
    try {
      const err = contentType.includes("application/json") ? await response.json() : await response.text();
      detail = typeof err === "string" ? err : (err.error || err.message || JSON.stringify(err));
    } catch (_) {}
    throw new Error(detail);
  }
  if (contentType.includes("application/json")) return response.json();
  return response;
}

function isLegacyStoragePath(path) {
  return typeof path === "string" && path.includes("/");
}

function message(id, text, type = "") {
  const el = $(id);
  if (!el) return;
  el.textContent = text;
  el.className = "message" + (type ? " " + type : "");
}

function busy(btn, value, text = "Please wait…") {
  if (!btn) return;
  if (!btn.dataset.originalText) btn.dataset.originalText = btn.textContent;
  btn.disabled = value;
  btn.textContent = value ? text : btn.dataset.originalText;
}

function safeDate(value) {
  if (!value) return "—";
  const d = new Date(value.length === 10 ? value + "T00:00:00" : value);
  return Number.isNaN(d.getTime()) ? value : d.toLocaleDateString();
}

function cleanName(name) {
  return name.normalize("NFKD").replace(/[^\w.\-]+/g, "_").slice(-120);
}

function escapeText(value) {
  return String(value ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;",
    '"': "&quot;", "'": "&#39;"
  })[c]);
}

// Photo ko thoda clear/enhance karke clean PDF banata hai
async function convertImageToClearPdf(file) {
  if (!window.jspdf || !window.jspdf.jsPDF) {
    return file; // Agar library load na ho toh original file bhej dega
  }

  return new Promise((resolve, reject) => {
    const img = new Image();
    const objectUrl = URL.createObjectURL(file);

    img.onload = () => {
      try {
        URL.revokeObjectURL(objectUrl);

        // Max width 1600px rakhte hain taaki PDF clear bhi rahe aur heavy na ho
        const maxWidth = 1600;
        let width = img.naturalWidth || img.width;
        let height = img.naturalHeight || img.height;
        if (width > maxWidth) {
          height = Math.round((height * maxWidth) / width);
          width = maxWidth;
        }

        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");

        // White background + thoda brightness & contrast enhance
        ctx.fillStyle = "#FFFFFF";
        ctx.fillRect(0, 0, width, height);
        ctx.filter = "contrast(1.18) brightness(1.06)";
        ctx.drawImage(img, 0, 0, width, height);

        const imgData = canvas.toDataURL("image/jpeg", 0.9);

        const { jsPDF } = window.jspdf;
        const isLandscape = width > height;
        const pdf = new jsPDF({
          orientation: isLandscape ? "landscape" : "portrait",
          unit: "mm",
          format: "a4"
        });

        const pageWidth = pdf.internal.pageSize.getWidth();
        const pageHeight = pdf.internal.pageSize.getHeight();
        const margin = 8;
        const availWidth = pageWidth - margin * 2;
        const availHeight = pageHeight - margin * 2;

        const ratio = Math.min(availWidth / width, availHeight / height);
        const finalWidth = width * ratio;
        const finalHeight = height * ratio;
        const x = (pageWidth - finalWidth) / 2;
        const y = (pageHeight - finalHeight) / 2;

        pdf.addImage(imgData, "JPEG", x, y, finalWidth, finalHeight);

        const baseName = file.name.replace(/\.[^/.]+$/, "");
        const pdfBlob = pdf.output("blob");
        const pdfFile = new File([pdfBlob], `${baseName}.pdf`, {
          type: "application/pdf"
        });

        resolve(pdfFile);
      } catch (err) {
        reject(err);
      }
    };

    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error("Could not read image to convert into PDF."));
    };

    img.src = objectUrl;
  });
}

function setSignedOutUI() {
  currentUser = null;
  allDocuments = [];
  pendingUsers = [];
  $("authPanel").classList.remove("hidden");
  $("appPanel").classList.add("hidden");
  $("adminPanel")?.classList.add("hidden");
  $("documentRows").replaceChildren();
  $("pendingUserRows")?.replaceChildren();
}

async function activateSession(user) {
  if (!user || sessionCheckInProgress) return;
  sessionCheckInProgress = true;
  try {
    const email = (user.email || "").toLowerCase();
    const admin = email === ADMIN_EMAIL;

    const { data: profile, error } = await db
      .from("user_profiles")
      .select("user_id,email,approved,status")
      .eq("user_id", user.id)
      .maybeSingle();

    if (error) {
      await db.auth.signOut();
      setSignedOutUI();
      message("authMessage", "Could not verify account approval. Please contact the admin. Details: " + error.message, "error");
      return;
    }

    if (!admin && (!profile || profile.approved !== true || profile.status === "rejected")) {
      await db.auth.signOut();
      setSignedOutUI();
      const text = profile?.status === "rejected"
        ? "Your registration was rejected. Please contact the administrator."
        : "Your account is waiting for admin approval. You can sign in after the admin approves it.";
      message("authMessage", text, "error");
      return;
    }

    if (admin && !profile) {
      message("authMessage", "Admin profile is missing in user_profiles. Ask the project admin to restore it.", "error");
      await db.auth.signOut();
      setSignedOutUI();
      return;
    }

    showSignedIn(user);
  } finally {
    sessionCheckInProgress = false;
  }
}

function showSignedIn(user) {
  currentUser = user || null;
  $("authPanel").classList.toggle("hidden", !!user);
  $("appPanel").classList.toggle("hidden", !user);

  if (!user) {
    allDocuments = [];
    $("documentRows").replaceChildren();
    $("adminPanel")?.classList.add("hidden");
    return;
  }

  $("userEmail").textContent =
    user.email + (isAdmin() ? " · Admin" : " · Employee");

  $("uploadPanel").classList.remove("hidden");
  $("uploadForm").querySelector("button[type=submit]").textContent = "Upload document";

  if (isAdmin()) {
    $("adminPanel")?.classList.remove("hidden");
    loadPendingUsers();
  } else {
    $("adminPanel")?.classList.add("hidden");
  }
  loadDocuments();
}

async function loadDocuments() {
  if (!currentUser) return;
  $("loading").classList.remove("hidden");
  message("uploadMessage", "");
  try {
    const result = await driveRequest("list");
    allDocuments = result.documents || [];
    renderDocuments();
  } catch (err) {
    message("uploadMessage", "Could not load documents: " + err.message, "error");
  } finally {
    $("loading").classList.add("hidden");
  }
}

async function loadPendingUsers() {
  if (!isAdmin()) return;
  const statusEl = $("approvalMessage");
  if (statusEl) message("approvalMessage", "Loading pending registrations…");
  try {
    const { data, error } = await db.from("user_profiles")
      .select("user_id,email,approved,status,created_at")
      .eq("approved", false)
      .neq("status", "rejected")
      .order("created_at", { ascending: true });
    if (error) throw error;
    pendingUsers = (data || []).filter(u => (u.email || "").toLowerCase() !== ADMIN_EMAIL);
    renderPendingUsers();
    message("approvalMessage", pendingUsers.length
      ? `${pendingUsers.length} account(s) waiting for approval.`
      : "No pending registrations.", "success");
  } catch (err) {
    message("approvalMessage", "Could not load pending users: " + err.message, "error");
  }
}

function renderPendingUsers() {
  const tbody = $("pendingUserRows");
  if (!tbody) return;
  tbody.replaceChildren();
  $("noPendingUsers")?.classList.toggle("hidden", pendingUsers.length > 0);

  for (const u of pendingUsers) {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${escapeText(u.email || "(no email)")}</td>
      <td>${escapeText(safeDate(u.created_at))}</td>
      <td><div class="actions">
        <button type="button" data-user-action="approve" data-user-id="${escapeText(u.user_id)}">Approve</button>
        <button type="button" class="secondary" data-user-action="reject" data-user-id="${escapeText(u.user_id)}">Reject</button>
      </div></td>`;
    tbody.appendChild(tr);
  }
}

async function updateUserApproval(userId, action) {
  if (!isAdmin()) return alert("Only the Admin can approve or reject registrations.");
  const user = pendingUsers.find(u => u.user_id === userId);
  if (!user) return;
  if (action === "reject" && !confirm(`Reject registration for ${user.email}?`)) return;

  const approve = action === "approve";
  const { error } = await db.from("user_profiles")
    .update({ approved: approve, status: approve ? "approved" : "rejected" })
    .eq("user_id", userId);

  if (error) {
    alert("Could not update approval: " + error.message);
    return;
  }
  await loadPendingUsers();
}

function renderDocuments() {
  const q = $("search").value.trim().toLowerCase();
  const filtered = allDocuments.filter(d =>
    [d.title, d.category, d.notes, d.document_date, d.original_file_name]
      .some(v => String(v || "").toLowerCase().includes(q))
  );

  const tbody = $("documentRows");
  tbody.replaceChildren();
  $("emptyState").classList.toggle("hidden", filtered.length > 0);

  for (const d of filtered) {
    const tr = document.createElement("tr");
    const fileName = d.original_file_name || "Document";
    const adminButtons = isAdmin()
      ? `<button type="button" class="secondary" data-action="edit" data-id="${escapeText(d.id)}">Edit</button>
         <button type="button" class="secondary" data-action="delete" data-id="${escapeText(d.id)}">Delete</button>`
      : "";

    tr.innerHTML = `
      <td>
        <div class="doc-name">${escapeText(d.title)}</div>
        <div class="doc-notes">${escapeText(fileName)}</div>
        ${d.notes ? `<div class="doc-notes">${escapeText(d.notes)}</div>` : ""}
      </td>
      <td>${escapeText(d.category || "Other")}</td>
      <td>${escapeText(safeDate(d.document_date))}</td>
      <td><div class="actions">
        <button type="button" data-action="open" data-id="${escapeText(d.id)}">Open / Download</button>
        ${adminButtons}
      </div></td>`;
    tbody.appendChild(tr);
  }
}

async function uploadDocument(event) {
  event.preventDefault();
  if (!currentUser) return;
  let file = $("uploadFile").files[0];
  if (!file) return message("uploadMessage", "Choose a photo or PDF first.", "error");

  const allowedTypes = ["application/pdf", "application/x-pdf", "image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"];
  const ext = (file.name.split(".").pop() || "").toLowerCase();
  const allowedExts = ["pdf", "jpg", "jpeg", "png", "webp", "heic", "heif"];
  if (!allowedTypes.includes(file.type) && !allowedExts.includes(ext)) {
    return message("uploadMessage", "Only PDF, JPG, PNG, WEBP or HEIC photos are allowed.", "error");
  }
  if (file.size > MAX_FILE_SIZE) return message("uploadMessage", "File is larger than 50 MB.", "error");

  const btn = $("uploadBtn");
  const isImage = file.type.startsWith("image/") || ["jpg", "jpeg", "png", "webp"].includes(ext);
  busy(btn, true, isImage ? "Converting to PDF…" : "Uploading…");
  message("uploadMessage", "");
  try {
    // Agar JPG / JPEG / PNG / WEBP hai toh automatically clear A4 PDF bana dega
    if (isImage && ext !== "heic" && ext !== "heif") {
      file = await convertImageToClearPdf(file);
    }

    busy(btn, true, "Uploading…");
    const form = new FormData();
    form.append("file", file);
    form.append("title", $("docTitle").value.trim());
    form.append("category", $("category").value);
    form.append("document_date", $("docDate").value || "");
    form.append("notes", $("notes").value.trim());
    await driveRequest("upload", { method: "POST", body: form });
    $("uploadForm").reset();
    message("uploadMessage", "Document uploaded successfully to Google Drive.", "success");
    await loadDocuments();
  } catch (err) {
    message("uploadMessage", "Upload failed: " + err.message, "error");
  } finally {
    busy(btn, false);
  }
}

async function openDocument(id) {
  const d = allDocuments.find(x => x.id === id);
  if (!d) return;
  try {
    if (isLegacyStoragePath(d.storage_path)) {
      const { data, error } = await db.storage.from(BUCKET).createSignedUrl(d.storage_path, 60);
      if (error) throw error;
      window.open(data.signedUrl, "_blank", "noopener,noreferrer");
      return;
    }

    const response = await driveRequest("download", {
      query: `&id=${encodeURIComponent(d.storage_path)}`
    });
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);

    // Direct Download (Save) with proper file name
    const a = document.createElement("a");
    a.href = url;
    a.download = d.original_file_name || d.title || "document";
    document.body.appendChild(a);
    a.click();
    a.remove();

    setTimeout(() => URL.revokeObjectURL(url), 60000);
  } catch (err) {
    alert("Could not save file: " + err.message);
  }
}

async function editDocument(id) {
  if (!isAdmin()) return alert("Only the Admin can edit documents.");
  const d = allDocuments.find(x => x.id === id);
  if (!d) return;
  const title = prompt("Document name:", d.title);
  if (title === null) return;
  if (!title.trim() || title.trim().length > 120) return alert("Name must be between 1 and 120 characters.");
  const notes = prompt("Notes:", d.notes || "");
  if (notes === null) return;
  try {
    if (isLegacyStoragePath(d.storage_path)) {
      const { error } = await db.from("documents").update({ title: title.trim(), notes: notes.trim() || null }).eq("id", id);
      if (error) throw error;
    } else {
      await driveRequest("update", { method: "PATCH", query: `&id=${encodeURIComponent(d.storage_path)}`, body: { title: title.trim(), notes: notes.trim() || null } });
    }
    await loadDocuments();
  } catch (err) {
    alert("Edit failed: " + err.message);
  }
}

async function deleteDocument(id) {
  if (!isAdmin()) return alert("Only the Admin can delete documents.");
  const d = allDocuments.find(x => x.id === id);
  if (!d || !confirm(`Delete "${d.title}" and its file? This cannot be undone.`)) return;
  try {
    if (isLegacyStoragePath(d.storage_path)) {
      const { error: fileError } = await db.storage.from(BUCKET).remove([d.storage_path]);
      if (fileError) throw fileError;
      const { error: rowError } = await db.from("documents").delete().eq("id", id);
      if (rowError) throw rowError;
    } else {
      await driveRequest("delete", { method: "DELETE", query: `&id=${encodeURIComponent(d.storage_path)}` });
    }
    await loadDocuments();
  } catch (err) {
    alert("Delete failed: " + err.message);
  }
}

async function connectGoogleDrive() {
  if (!isAdmin()) return alert("Only the Admin can connect Google Drive.");
  const btn = $("connectDriveBtn");
  busy(btn, true, "Connecting…");
  try {
    const result = await driveRequest("authorize");
    if (!result.authorization_url) throw new Error("Authorization URL was not returned by the server.");
    window.location.href = result.authorization_url;
  } catch (err) {
    alert("Could not connect Google Drive: " + err.message);
    busy(btn, false);
  }
}

$("authForm").addEventListener("submit", async e => {
  e.preventDefault();
  const btn = $("signInBtn");
  busy(btn, true, "Signing in…");
  message("authMessage", "");
  try {
    const { data, error } = await db.auth.signInWithPassword({
      email: $("email").value.trim(),
      password: $("password").value
    });
    if (error) throw error;
    await activateSession(data.user);
  } catch (err) {
    message("authMessage", err.message, "error");
  } finally {
    busy(btn, false);
  }
});

$("signUpBtn").addEventListener("click", async () => {
  const btn = $("signUpBtn");
  busy(btn, true, "Creating…");
  message("authMessage", "");
  try {
    const email = $("email").value.trim();
    const password = $("password").value;
    if (!email || password.length < 6) {
      message("authMessage", "Enter a valid email and a password of at least 6 characters.", "error");
      return;
    }
    const { data, error } = await db.auth.signUp({ email, password });
    if (error) throw error;

    message("authMessage",
      data.session
        ? "Account created. It must be approved by the admin before you can sign in."
        : "Registration submitted. Confirm your email if requested. The admin must approve your account before login.",
      "success");
  } catch (err) {
    message("authMessage", err.message, "error");
  } finally {
    busy(btn, false);
  }
});

$("signOutBtn").addEventListener("click", async () => {
  const { error } = await db.auth.signOut();
  if (error) return alert(error.message);
  setSignedOutUI();
});

$("uploadForm").addEventListener("submit", uploadDocument);
$("search").addEventListener("input", renderDocuments);
$("refreshBtn").addEventListener("click", loadDocuments);
$("refreshPendingBtn")?.addEventListener("click", loadPendingUsers);
$("connectDriveBtn")?.addEventListener("click", connectGoogleDrive);

$("pendingUserRows")?.addEventListener("click", async e => {
  const btn = e.target.closest("button[data-user-action]");
  if (!btn) return;
  await updateUserApproval(btn.dataset.userId, btn.dataset.userAction);
});

$("documentRows").addEventListener("click", async e => {
  const btn = e.target.closest("button[data-action]");
  if (!btn) return;
  if (btn.dataset.action === "open") await openDocument(btn.dataset.id);
  if (btn.dataset.action === "edit") await editDocument(btn.dataset.id);
  if (btn.dataset.action === "delete") await deleteDocument(btn.dataset.id);
});

db.auth.getSession().then(({ data, error }) => {
  if (error) {
    message("authMessage", "Could not restore session: " + error.message, "error");
    return;
  }
  if (data.session?.user) activateSession(data.session.user);
});
db.auth.onAuthStateChange((_event, session) => {
  if (!session?.user) {
    setSignedOutUI();
  } else if ((session.user.id || null) !== (currentUser?.id || null)) {
    setTimeout(() => activateSession(session.user), 0);
  }
});
