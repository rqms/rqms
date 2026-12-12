import { createClient } from "https://esm.sh/@supabase/supabase-js@2.105.0";
import bcrypt from "npm:bcryptjs@2.4.3";
import { corsHeaders } from "npm:@supabase/supabase-js@2.105.0/cors";

function readDefaultKey(variableName: string): string | null {
  const raw = Deno.env.get(variableName);
  if (!raw) return null;
  try {
    const keys = JSON.parse(raw);
    const value = keys && typeof keys === "object" && !Array.isArray(keys) ? keys.default : null;
    return typeof value === "string" && value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

const supabaseUrl = Deno.env.get("SUPABASE_URL");
const anonKey = readDefaultKey("SUPABASE_PUBLISHABLE_KEYS") ?? Deno.env.get("SUPABASE_ANON_KEY");
const serviceRoleKey = readDefaultKey("SUPABASE_SECRET_KEYS") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
if (!supabaseUrl || !anonKey || !serviceRoleKey) {
  throw new Error("Supabase URL and API keys are not configured.");
}
const admin = createClient(supabaseUrl, serviceRoleKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

function reply(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" },
  });
}

function isId(value: unknown): value is string {
  return typeof value === "string" && value.length >= 8 && value.length <= 80;
}

function isQrKey(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function isDriveId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{10,200}$/.test(value);
}

function isOptionalResourceKey(value: unknown): boolean {
  return value === undefined || value === null || value === "" ||
    (typeof value === "string" && /^[a-zA-Z0-9_-]{1,256}$/.test(value));
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function sameSecret(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let result = 0;
  for (let i = 0; i < a.length; i++) result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return result === 0;
}

async function findBand(id: string) {
  return await admin.from("musicians").select(
    "id,owner_user_id,admin_qr_token_hash,settings_pin_hash,settings_pin_failed_attempts,settings_pin_locked_until,drive_folder_id,drive_folder_resource_key",
  ).eq("id", id).maybeSingle();
}

async function requireBand(id: string, key: string) {
  const { data, error } = await findBand(id);
  if (error || !data || typeof data.admin_qr_token_hash !== "string") return null;
  const suppliedHash = await sha256Hex(key);
  return sameSecret(data.admin_qr_token_hash, suppliedHash) ? data : null;
}

async function requireVerifiedOwner(request: Request) {
  const authorization = request.headers.get("Authorization");
  if (!authorization?.startsWith("Bearer ")) return null;
  const caller = createClient(supabaseUrl, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: authorization } },
  });
  const { data, error } = await caller.auth.getUser();
  const user = data.user;
  if (error || !user || !(user.email_confirmed_at || user.confirmed_at)) return null;
  return user;
}

async function allowRegistration(request: Request) {
  const forwarded = request.headers.get("cf-connecting-ip") ??
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  if (!forwarded) return null;
  const ipHash = await sha256Hex(`${serviceRoleKey}:${forwarded}`);
  const { data, error } = await admin.rpc("rqms_allow_registration", { p_ip_hash: ipHash });
  if (error) return null;
  return data === true;
}

async function verifyPin(band: Record<string, unknown>, pin: unknown, id: string) {
  if (typeof pin !== "string" || !/^\d{6}$/.test(pin)) {
    return { ok: false as const, status: 400, message: "กรุณาใส่ PIN 6 หลัก" };
  }
  const lockedUntil = band.settings_pin_locked_until;
  if (typeof lockedUntil === "string" && Date.parse(lockedUntil) > Date.now()) {
    return { ok: false as const, status: 429, message: "ใส่ PIN ผิดหลายครั้ง กรุณารอสักครู่แล้วลองใหม่" };
  }
  const hash = band.settings_pin_hash;
  if (typeof hash !== "string" || !bcrypt.compareSync(pin, hash)) {
    const { error: counterError } = await admin.rpc("rqms_record_pin_failure", { p_artist_id: id });
    if (counterError) return { ok: false as const, status: 500, message: "ตรวจสอบ PIN ไม่สำเร็จ กรุณาลองใหม่" };
    return { ok: false as const, status: 401, message: "PIN ไม่ถูกต้อง" };
  }
  const { error: resetError } = await admin.from("musicians")
    .update({ settings_pin_failed_attempts: 0, settings_pin_locked_until: null }).eq("id", id);
  if (resetError) return { ok: false as const, status: 500, message: "ตรวจสอบ PIN ไม่สำเร็จ กรุณาลองใหม่" };
  return { ok: true as const };
}

Deno.serve(async (request: Request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (request.method !== "POST") return reply(405, { error: "method_not_allowed" });

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return reply(400, { error: "invalid_json" });
  }

  const action = body.action;
  const id = body.artistId;

  if (action === "create") {
    const user = await requireVerifiedOwner(request);
    const authorization = request.headers.get("Authorization") ?? "";
    const bearerValue = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
    const hasBearer = bearerValue.length > 0 && bearerValue !== anonKey;
    const displayName = typeof body.displayName === "string" ? body.displayName.trim() : "";
    const qrKey = body.qrKey;
    const pin = body.settingsPin;
    if (hasBearer && !user) return reply(401, { error: "verified_email_required" });
    if (!isId(id) || !displayName || displayName.length > 80 || !isQrKey(qrKey) || typeof pin !== "string" || !/^\d{6}$/.test(pin)) {
      return reply(400, { error: "invalid_registration" });
    }

    const registrationAllowed = await allowRegistration(request);
    if (registrationAllowed === null) return reply(503, { error: "registration_protection_unavailable" });
    if (!registrationAllowed) return reply(429, { error: "registration_rate_limited" });

    const { data: existing, error: lookupError } = await admin.from("musicians").select("id,owner_user_id").eq("id", id).maybeSingle();
    if (lookupError) return reply(500, { error: "registration_lookup_failed" });
    if (existing) {
      if (user) {
        if (existing.owner_user_id !== user.id) return reply(409, { error: "artist_id_in_use" });
      } else {
        const existingBand = await findBand(id);
        if (existingBand.error || !existingBand.data || existingBand.data.owner_user_id !== null) {
          return reply(409, { error: "artist_id_in_use" });
        }
        const suppliedQrHash = await sha256Hex(qrKey);
        if (typeof existingBand.data.admin_qr_token_hash !== "string" ||
          !sameSecret(existingBand.data.admin_qr_token_hash, suppliedQrHash) ||
          typeof existingBand.data.settings_pin_hash !== "string" ||
          !bcrypt.compareSync(pin, existingBand.data.settings_pin_hash)) {
          return reply(409, { error: "artist_id_in_use" });
        }
      }
    }

    const qrHash = await sha256Hex(qrKey);
    const pinHash = bcrypt.hashSync(pin, 12);
    const values = {
      id,
      display_name: displayName,
      owner_user_id: user?.id ?? existing?.owner_user_id ?? null,
      admin_qr_token_hash: qrHash,
      settings_pin_hash: pinHash,
      settings_pin_failed_attempts: 0,
      settings_pin_locked_until: null,
    };
    const result = existing
      ? await admin.from("musicians").update(values).eq("id", id)
      : await admin.from("musicians").insert(values);
    if (result.error) return reply(500, { error: "registration_failed" });
    return reply(200, { ok: true });
  }

  if (!isId(id) || !isQrKey(body.qrKey)) return reply(400, { error: "invalid_dashboard_link" });
  const band = await requireBand(id, body.qrKey);
  if (!band) return reply(403, { error: "invalid_dashboard_link" });

  if (action === "set_drive_folder") {
    const folderId = body.folderId;
    const resourceKey = body.resourceKey;
    if (!isDriveId(folderId) || !isOptionalResourceKey(resourceKey)) {
      return reply(400, { error: "invalid_drive_folder" });
    }
    const normalizedResourceKey = typeof resourceKey === "string" ? resourceKey : "";
    const driveApiKey = Deno.env.get("GOOGLE_DRIVE_API_KEY");
    if (!driveApiKey) return reply(503, { error: "GOOGLE_DRIVE_API_KEY_not_configured" });

    const folderHeaders = normalizedResourceKey
      ? { "X-Goog-Drive-Resource-Keys": `${folderId}/${normalizedResourceKey}` }
      : {};
    try {
      const metadataParams = new URLSearchParams({
        key: driveApiKey,
        supportsAllDrives: "true",
        fields: "id,mimeType",
      });
      const metadataResponse = await fetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(folderId)}?${metadataParams}`,
        { headers: folderHeaders, signal: AbortSignal.timeout(12000) },
      );
      const metadata = await metadataResponse.json().catch(() => ({}));
      if (!metadataResponse.ok || metadata.id !== folderId || metadata.mimeType !== "application/vnd.google-apps.folder") {
        return reply(400, { error: "drive_folder_not_accessible_or_not_a_folder" });
      }
    } catch {
      return reply(502, { error: "Google Drive: could not verify folder" });
    }

    const { data, error } = await admin.from("musicians").update({
      drive_folder_id: folderId,
      drive_folder_resource_key: normalizedResourceKey || null,
    }).eq("id", id).select("id").maybeSingle();
    if (error) {
      const sensitiveValues = [driveApiKey, id, folderId, normalizedResourceKey, body.qrKey]
        .filter((value): value is string => typeof value === "string" && value.length > 0);
      const safeMessage = sensitiveValues.reduce(
        (message, value) => message.split(value).join("[REDACTED]"),
        typeof error.message === "string" ? error.message : "Unknown database error",
      ).slice(0, 240);
      const safeCode = typeof error.code === "string" && /^[A-Z0-9_]{2,24}$/.test(error.code)
        ? error.code
        : "unknown";
      console.error("drive_folder_save_failed", { code: safeCode, message: safeMessage });
      return reply(500, { error: "drive_folder_save_failed" });
    }
    if (!data) return reply(404, { error: "artist_not_found" });
    return reply(200, { ok: true, driveFolderId: folderId });
  }

  if (action === "drive_image") {
    const fileId = body.fileId;
    const folderId = band.drive_folder_id;
    const rawFolderResourceKey = band.drive_folder_resource_key;
    if (!isDriveId(fileId)) return reply(400, { error: "invalid_drive_image_request" });
    if (!isDriveId(folderId)) return reply(409, { error: "drive_folder_not_configured" });
    if (!isOptionalResourceKey(rawFolderResourceKey)) return reply(500, { error: "drive_folder_configuration_invalid" });
    const folderResourceKey = typeof rawFolderResourceKey === "string" ? rawFolderResourceKey : "";
    const driveApiKey = Deno.env.get("GOOGLE_DRIVE_API_KEY");
    if (!driveApiKey) return reply(503, { error: "GOOGLE_DRIVE_API_KEY_not_configured" });

    try {
      let fileResourceKey = "";
      let membershipPageToken = "";
      let membershipPages = 0;
      let fileIsInFolder = false;
      const folderHeaders = folderResourceKey
        ? { "X-Goog-Drive-Resource-Keys": `${folderId}/${folderResourceKey}` }
        : {};
      do {
        const membershipParams = new URLSearchParams({
          q: `'${folderId}' in parents and trashed = false`,
          pageSize: "1000",
          fields: "nextPageToken,files(id,resourceKey)",
          key: driveApiKey,
          supportsAllDrives: "true",
          includeItemsFromAllDrives: "true",
        });
        if (membershipPageToken) membershipParams.set("pageToken", membershipPageToken);
        const membershipResponse = await fetch(
          `https://www.googleapis.com/drive/v3/files?${membershipParams}`,
          { headers: folderHeaders, signal: AbortSignal.timeout(12000) },
        );
        const membershipData = await membershipResponse.json().catch(() => ({}));
        if (!membershipResponse.ok) {
          const detail = typeof membershipData?.error?.message === "string" ? membershipData.error.message : "Drive folder membership check failed";
          return reply(502, { error: `Google Drive: ${detail}` });
        }
        const files = Array.isArray(membershipData.files) ? membershipData.files : [];
        const matchingFile = files.find((item: Record<string, unknown>) => item.id === fileId);
        if (matchingFile) {
          if (!isOptionalResourceKey(matchingFile.resourceKey)) return reply(502, { error: "Google Drive: invalid image resource key" });
          fileResourceKey = typeof matchingFile.resourceKey === "string" ? matchingFile.resourceKey : "";
          fileIsInFolder = true;
        }
        membershipPageToken = typeof membershipData.nextPageToken === "string" ? membershipData.nextPageToken : "";
        membershipPages += 1;
      } while (!fileIsInFolder && membershipPageToken && membershipPages < 10);
      if (!fileIsInFolder) return reply(403, { error: "drive_file_not_in_folder" });

      const resourceKeyPairs = [
        fileResourceKey ? `${fileId}/${fileResourceKey}` : "",
        folderResourceKey ? `${folderId}/${folderResourceKey}` : "",
      ].filter(Boolean);
      const driveHeaders = resourceKeyPairs.length
        ? { "X-Goog-Drive-Resource-Keys": resourceKeyPairs.join(",") }
        : {};
      const metadataParams = new URLSearchParams({
        key: driveApiKey,
        supportsAllDrives: "true",
        fields: "id,mimeType,capabilities(canDownload)",
      });
      const metadataResponse = await fetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?${metadataParams}`,
        { headers: driveHeaders, signal: AbortSignal.timeout(12000) },
      );
      const metadata = await metadataResponse.json().catch(() => ({}));
      if (!metadataResponse.ok) {
        const detail = typeof metadata?.error?.message === "string" ? metadata.error.message : "Drive metadata request failed";
        return reply(502, { error: `Google Drive: ${detail}` });
      }
      if (metadata.id !== fileId) return reply(404, { error: "drive_image_not_found" });
      if (typeof metadata.mimeType !== "string" || !metadata.mimeType.startsWith("image/")) {
        return reply(415, { error: "drive_file_is_not_an_image" });
      }
      if (metadata.capabilities?.canDownload === false) return reply(403, { error: "drive_image_download_disabled" });

      const downloadParams = new URLSearchParams({ key: driveApiKey, supportsAllDrives: "true", alt: "media" });
      const imageResponse = await fetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?${downloadParams}`,
        { headers: driveHeaders, signal: AbortSignal.timeout(25000) },
      );
      if (!imageResponse.ok || !imageResponse.body) {
        const errorData = await imageResponse.json().catch(() => ({}));
        const detail = typeof errorData?.error?.message === "string" ? errorData.error.message : "Drive image download failed";
        return reply(502, { error: `Google Drive: ${detail}` });
      }
      const contentType = (imageResponse.headers.get("Content-Type") || metadata.mimeType).split(";")[0];
      if (!contentType.startsWith("image/")) return reply(415, { error: "drive_response_is_not_an_image" });
      return new Response(imageResponse.body, {
        status: 200,
        headers: {
          ...corsHeaders,
          "Content-Type": contentType,
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    } catch {
      return reply(502, { error: "Google Drive: could not load original image" });
    }
  }

  if (action === "drive_list") {
    const folderId = band.drive_folder_id;
    const rawResourceKey = band.drive_folder_resource_key;
    const pageToken = body.pageToken;
    if (!isDriveId(folderId)) return reply(409, { error: "drive_folder_not_configured" });
    if (!isOptionalResourceKey(rawResourceKey)) return reply(500, { error: "drive_folder_configuration_invalid" });
    const resourceKey = typeof rawResourceKey === "string" ? rawResourceKey : "";
    if (pageToken !== undefined && (typeof pageToken !== "string" || pageToken.length > 2048)) {
      return reply(400, { error: "invalid_drive_page_token" });
    }
    const driveApiKey = Deno.env.get("GOOGLE_DRIVE_API_KEY");
    if (!driveApiKey) return reply(503, { error: "GOOGLE_DRIVE_API_KEY_not_configured" });

    const params = new URLSearchParams({
      q: `'${folderId}' in parents and trashed = false`,
      pageSize: "1000",
      orderBy: "name",
      fields: "nextPageToken,files(id,name,mimeType,resourceKey)",
      key: driveApiKey,
      supportsAllDrives: "true",
      includeItemsFromAllDrives: "true",
    });
    if (typeof pageToken === "string" && pageToken) params.set("pageToken", pageToken);

    try {
      const driveResponse = await fetch(`https://www.googleapis.com/drive/v3/files?${params}`, {
        headers: resourceKey ? { "X-Goog-Drive-Resource-Keys": `${folderId}/${resourceKey}` } : {},
        signal: AbortSignal.timeout(12000),
      });
      const driveData = await driveResponse.json();
      if (!driveResponse.ok) {
        const detail = typeof driveData?.error?.message === "string" ? driveData.error.message : "Drive API request failed";
        return reply(502, { error: `Google Drive: ${detail}` });
      }
      const files = Array.isArray(driveData.files)
        ? driveData.files.filter((file: Record<string, unknown>) =>
          typeof file.id === "string" && typeof file.name === "string" &&
          typeof file.mimeType === "string" && file.mimeType.startsWith("image/"))
          .map((file: Record<string, unknown>) => ({
            id: file.id,
            name: file.name,
          }))
        : [];
      return reply(200, { ok: true, files, nextPageToken: driveData.nextPageToken || null });
    } catch {
      return reply(502, { error: "Google Drive: could not load folder images" });
    }
  }

  if (action === "dashboard") {
    const [{ data: musician, error: musicianError }, { data: requests, error: requestError }, { data: history, error: historyError }] = await Promise.all([
      admin.from("musicians").select("id,display_name,current_venue,is_active,current_round_confirmed,request_paused,social_contact,drive_folder_id").eq("id", id).single(),
      admin.from("requests").select("id,song_name,customer_name,status,created_at").eq("musician_id", id).in("status", ["waiting", "pending"]).order("created_at", { ascending: true }),
      admin.from("requests").select("id,song_name,customer_name,status,created_at").eq("musician_id", id).in("status", ["played", "declined"]).order("created_at", { ascending: false }).limit(100),
    ]);
    if (musicianError || requestError || historyError || !musician) return reply(500, { error: "dashboard_load_failed" });
    return reply(200, { ok: true, musician, requests: requests || [], history: history || [] });
  }

  if (action === "set_state") {
    if (typeof body.isActive !== "boolean") return reply(400, { error: "invalid_state" });
    const venue = typeof body.venue === "string" ? body.venue.trim().slice(0, 120) : "";
    if (body.isActive && !venue) return reply(400, { error: "venue_confirmation_required" });
    const updates: Record<string, unknown> = {
      is_active: body.isActive,
      current_round_confirmed: body.isActive,
      request_paused: false,
    };
    if (body.isActive) updates.current_venue = venue;
    const { error } = await admin.from("musicians").update(updates).eq("id", id);
    return error ? reply(500, { error: "state_update_failed" }) : reply(200, { ok: true, isActive: body.isActive, roundConfirmed: body.isActive, venue: body.isActive ? venue : null, requestPaused: false });
  }

  if (action === "set_request_paused") {
    if (typeof body.paused !== "boolean") return reply(400, { error: "invalid_pause_state" });
    const { error } = await admin.from("musicians").update({ request_paused: body.paused }).eq("id", id);
    return error ? reply(500, { error: "pause_state_update_failed" }) : reply(200, { ok: true, paused: body.paused });
  }

  if (action === "set_request_status") {
    const requestId = typeof body.requestId === "string" || typeof body.requestId === "number" ? String(body.requestId) : "";
    const status = body.status;
    if (!requestId || !["played", "declined"].includes(String(status))) return reply(400, { error: "invalid_request_update" });
    const { data, error } = await admin.from("requests").update({ status }).eq("id", requestId).eq("musician_id", id).select("id").maybeSingle();
    if (error) return reply(500, { error: "request_update_failed" });
    if (!data) return reply(404, { error: "request_not_found" });
    return reply(200, { ok: true });
  }

  if (action === "get_settings" || action === "save_settings") {
    const verified = await verifyPin(band, body.settingsPin, id);
    if (!verified.ok) return reply(verified.status, { error: verified.message });

    if (action === "get_settings") {
      const { data, error } = await admin.from("musicians").select("display_name,genres,social_contact,promptpay,recommended_songs").eq("id", id).single();
      return error ? reply(500, { error: "settings_load_failed" }) : reply(200, { ok: true, settings: data });
    }

    const updates = body.settings;
    if (!updates || typeof updates !== "object" || Array.isArray(updates)) return reply(400, { error: "invalid_settings" });
    const displayName = typeof updates.display_name === "string" ? updates.display_name.trim() : "";
    const genres = typeof updates.genres === "string" ? updates.genres : "";
    const socialContact = typeof updates.social_contact === "string" ? updates.social_contact.trim() : "";
    const promptpay = typeof updates.promptpay === "string" ? updates.promptpay.trim() : "";
    const recommendedSongs = typeof updates.recommended_songs === "string" ? updates.recommended_songs : "";
    if (!displayName || displayName.length > 80 || genres.length > 1000 || socialContact.length > 500 || promptpay.length > 80 || recommendedSongs.length > 2000) {
      return reply(400, { error: "settings_too_long_or_empty" });
    }
    const { error } = await admin.from("musicians").update({
      display_name: displayName,
      genres,
      social_contact: socialContact,
      promptpay,
      recommended_songs: recommendedSongs,
    }).eq("id", id);
    return error ? reply(500, { error: "settings_save_failed" }) : reply(200, { ok: true });
  }

  return reply(400, { error: "unknown_action" });
});
