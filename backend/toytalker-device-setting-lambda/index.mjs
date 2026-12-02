// Node.js 18+ / ESM（index.mjs）
// Handler: index.handler
// Env: ZAKICORP_API_KEY, ZAKICORP_TTS_URL（ZakiCorpカスタムボイス登録用）, CARTESIA_API_KEY（Cartesiaクローンボイス用）
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand, ScanCommand, DeleteCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { S3Client, PutObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { ensureSecrets, secret } from "../shared/secrets.mjs";
import { tableName } from "../shared/tables.mjs";
import { getBalance, listLedgerBetween } from "../shared/wallet.mjs";
import { jstDate, jstDayRange } from "../shared/jst.mjs";
import { loadPricingCache, calcCostJpy, calcTtsCost } from "../shared/cost.mjs";
import { startTrace, describeClient } from "../shared/trace.mjs";
import { STT_WAITS } from "../shared/device-settings.mjs";
import { authenticate, authGate, describeAuth, resolveOwner, ownerGate, publicDeviceRow, touchLogin, AUTH_REQUIRED } from "../shared/auth.mjs";

const client = new DynamoDBClient({ region: "ap-northeast-1" });
const ddb = DynamoDBDocumentClient.from(client);
const s3 = new S3Client({ region: "ap-northeast-1" });
const SPEAKERS_BUCKET = "toytalker-tts-speakers";

// ボイス一覧の並び順。各行の sort_order（数値、小さいほど先）で並べ、無い行は末尾。同じ値の中はラベル順。
// アプリは受け取った順のまま表示するので、並びを変えたいときは DynamoDB の sort_order を直すだけでよい。
function sortVoices(items) {
  const order = (v) => (typeof v.sort_order === "number" ? v.sort_order : Number(v.sort_order) || 9999);
  return [...items].sort((a, b) => order(a) - order(b) || String(a.label ?? "").localeCompare(String(b.label ?? ""), "ja"));
}

// ---- テーブル定義 ----
const DEVICES_TABLE        = tableName("devices");
const VOICES_TABLE         = tableName("voices");
const CHARACTERS_TABLE     = tableName("characters");
const CHAT_LOGS_TABLE      = tableName("chat-logs");
const LLMS_TABLE           = tableName("llms");
const USAGE_TABLE          = tableName("usage");
const EXCHANGE_RATES_TABLE = tableName("exchange-rates");

// 台帳の consume 行から日次詳細の内訳を作る（2026-10-31以降。それより前は chat-logs のコスト列）
function costsFromLedger(row) {
  const tool = Array.isArray(row.tool_usage) && row.tool_usage.length > 0 ? { cost: row.cost_tool ?? 0, items: row.tool_usage } : null;
  return {
    stt: { cost: row.cost_stt ?? 0, characters: row.stt_chars ?? 0 },
    llm: { cost: row.cost_llm ?? 0, tokens_in: row.llm_tokens_in, tokens_out: row.llm_tokens_out, provider: row.llm_provider, model: row.llm_model },
    tts: { cost: row.cost_tts ?? 0, characters: row.tts_chars, provider: row.tts_provider, model: row.tts_provider },
    tool,
    total: -(Number(row.amount_jpy) || 0),
  };
}

// 台帳にも chat-logs にも金額が無い古いターン（2026-10 より前）の金額を、いまの単価で計算し直す。
// 計算は backend/shared/cost.mjs（本文と同じ式）。先に loadPricingCache を待っておく
function calcCostFromLog(assistantItem, userContent, usdJpyRate) {
  const round = (v) => Math.round(v * 1000) / 1000;
  const result = { stt: null, llm: null, tts: null, total: 0 };

  // LLM
  const tokIn = Number(assistantItem.llm_tokens_in) || 0;
  const tokOut = Number(assistantItem.llm_tokens_out) || 0;
  const llm = (tokIn || tokOut) && assistantItem.llm_provider
    ? calcCostJpy({ providerApiType: `${assistantItem.llm_provider}#llm`, model: assistantItem.llm_model, tokensIn: tokIn, tokensOut: tokOut, usdJpyRate }) : null;
  if (llm) {
    result.llm = { cost: round(llm.costJpy), tokens_in: tokIn, tokens_out: tokOut, provider: assistantItem.llm_provider, model: assistantItem.llm_model };
    result.total += llm.costJpy;
  }

  // TTS（文字数だけが残っている。音声の長さは分からないので文字ぶんだけ）
  const ttsVendor = assistantItem.tts_provider;
  const chars = Number(assistantItem.tts_input_units) || 0;
  const tts = ttsVendor ? calcTtsCost({ vendor: ttsVendor, chars, usdJpyRate }) : null;
  if (tts) {
    result.tts = { cost: round(tts.costJpy), characters: chars, provider: ttsVendor, model: ttsVendor };
    result.total += tts.costJpy;
  }

  // STT (確定文の文字数から概算)
  const userChars = userContent?.length ?? 0;
  const stt = userChars > 0 ? calcCostJpy({ providerApiType: "soniox#stt", userMessageChars: userChars, usdJpyRate }) : null;
  if (stt) {
    result.stt = { cost: round(stt.costJpy), characters: userChars };
    result.total += stt.costJpy;
  }

  result.total = round(result.total);
  return result;
}

const response = (statusCode, body) => ({
  statusCode,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

/**
 * 本人確認（ロードマップ4、docs/auth.md）。
 *   - トークン付き（auth "user"）: users テーブルの owner_id を使う。クライアントが名乗る owner_id は無視する。
 *   - トークン無しで通す環境（RnD。auth "none"）: 従来どおりクエリ・本文の owner_id を使う。
 * 行の所有者確認は ownerGate（他人の行は 403）。
 */
export const handler = async (event, context) => {
  const start = Date.now();
  const method = event.requestContext?.http?.method ?? "GET";
  const path   = event.rawPath ?? "/";
  let body = {};
  try { body = event.body ? JSON.parse(event.body) : {}; } catch { body = {}; }
  // 切り分け用のログ。1リクエスト1行のJSON（backend/shared/trace.mjs）。本文の中身（キャラクターのプロンプト等）は書かない
  const trace = startTrace("settings", { event, context, t0: start });
  trace.set({ method, path: path.split("/").slice(0, 3).join("/"), ...describeClient(event, body) });
  try {
    await ensureSecrets();
    trace.mark("secrets");
    const identity = await authenticate(event);
    trace.set(describeAuth(identity));
    const denied = authGate(identity);
    if (denied) {
      trace.set({ status: denied.statusCode, reason: denied.error });
      return response(denied.statusCode, { error: denied.error });
    }
    const claimed = event.queryStringParameters?.owner_id ?? (typeof body.owner_id === "string" ? body.owner_id : undefined);
    const who = await resolveOwner(identity, claimed);
    if (who.created) trace.set({ user_created: true });
    trace.set({ owner_id: who.ownerId });
    trace.mark("auth");
    const result = await route(method, path, event, body, identity, who, trace);
    trace.set({ status: result.statusCode });
    return result;
  } catch (err) {
    trace.error("handler", err);
    trace.set({ status: 500 });
    return response(500, { error: err?.message ?? "Internal server error" });
  } finally {
    trace.finish();
  }
};

async function route(method, path, event, body, identity, who, trace) {
  // 本人の owner_id。トークン無し（RnD）はクライアントの自称。昔のクライアントは付けないことがあるので既定値で補う
  const ownerId = who.ownerId;
  const ownerOr = (fallback) => ownerId ?? fallback;
  const deny = (gate) => { trace.set({ reason: gate.error }); return response(gate.statusCode, { error: gate.error }); };
  {
    // ---- GET /me ---- 本人（アプリがログイン直後と起動時に呼ぶ。初回はアカウントの owner_id を新しく発行する。docs/auth.md）
    if (method === "GET" && path === "/me") {
      if (identity.auth !== "user") {
        return response(200, { auth: "none", owner_id: ownerId, auth_required: AUTH_REQUIRED });
      }
      await touchLogin(identity.sub);
      return response(200, {
        auth: "user", owner_id: ownerId, email: identity.email, provider: identity.provider, // トークンの値（users には持たない）
        created: who.created, auth_required: AUTH_REQUIRED,
      });
    }

    // ---- GET /llms ---- LLM一覧取得
    if (method === "GET" && path === "/llms") {
      const result = await ddb.send(new ScanCommand({ TableName: LLMS_TABLE }));
      return response(200, { llms: result.Items ?? [] });
    }

    // ---- GET /voices ---- ボイス一覧取得（利用者個人のカスタムボイスは除く。owner_id が無い行と system 行だけ）
    if (method === "GET" && path === "/voices") {
      const result = await ddb.send(new ScanCommand({ TableName: VOICES_TABLE }));
      const voices = sortVoices((result.Items ?? []).filter(v => !v.owner_id || v.owner_id === "system"));
      return response(200, { voices });
    }

    // ---- GET /characters ---- キャラクター一覧取得（system + 自分のキャラ）
    if (method === "GET" && path === "/characters") {
      const userId = ownerOr("user_123");
      const result = await ddb.send(new ScanCommand({
        TableName: CHARACTERS_TABLE,
        FilterExpression: "owner_id = :system OR owner_id = :userId",
        ExpressionAttributeValues: { ":system": "system", ":userId": userId },
      }));
      const sorted = (result.Items ?? []).sort((a, b) =>
        (a.created_at ?? "").localeCompare(b.created_at ?? "")
      );
      return response(200, { characters: sorted });
    }

    // ---- POST /characters ---- キャラクター作成
    if (method === "POST" && path === "/characters") {
      const { name, description = "", personality_prompt = "", voice_id = "elevenlabs_sameno", llm_id = "openai_gpt41mini" } = body;
      const owner_id = ownerOr("user_123");
      if (!name) return response(400, { error: "name is required" });

      const character_id = `${owner_id}_${Date.now()}`;
      await ddb.send(new PutCommand({
        TableName: CHARACTERS_TABLE,
        Item: {
          character_id,
          owner_id,
          name,
          description,
          personality_prompt,
          voice_id,
          llm_id,
          created_at: new Date().toISOString(),
        },
      }));
      return response(200, { character_id, message: "Character created" });
    }

    // ---- PUT /characters/{character_id} ---- キャラクター更新
    if (method === "PUT" && path.startsWith("/characters/")) {
      const character_id = decodeURIComponent(path.split("/")[2]);
      const { name, description, personality_prompt, voice_id } = body;
      const existing = await ddb.send(new GetCommand({ TableName: CHARACTERS_TABLE, Key: { character_id } }));
      if (!existing.Item) return response(404, { error: "Character not found" });
      if (existing.Item.owner_id === "system") return response(403, { error: "Cannot edit system character" });
      const gate = ownerGate(identity, ownerId, existing.Item);
      if (gate) return deny(gate);

      // name / description は DynamoDB 予約語なので ExpressionAttributeNames でエスケープ
      const updates = [];
      const vals = {};
      const names = {};
      if (name              !== undefined) { updates.push("#nm = :n");  names["#nm"] = "name";        vals[":n"] = name; }
      if (description       !== undefined) { updates.push("#ds = :d");  names["#ds"] = "description"; vals[":d"] = description; }
      if (personality_prompt !== undefined) { updates.push("personality_prompt = :p");                 vals[":p"] = personality_prompt; }
      if (voice_id          !== undefined) { updates.push("voice_id = :v");                            vals[":v"] = voice_id; }
      if (body.llm_id       !== undefined) { updates.push("llm_id = :l");                              vals[":l"] = body.llm_id; }
      if (updates.length === 0) return response(400, { error: "No fields to update" });

      await ddb.send(new UpdateCommand({
        TableName: CHARACTERS_TABLE,
        Key: { character_id },
        UpdateExpression: "SET " + updates.join(", "),
        ExpressionAttributeNames: Object.keys(names).length ? names : undefined,
        ExpressionAttributeValues: vals,
      }));
      return response(200, { character_id, message: "Character updated" });
    }

    // ---- DELETE /characters/{character_id} ---- キャラクター削除（自分のキャラのみ）
    if (method === "DELETE" && path.startsWith("/characters/")) {
      const character_id = decodeURIComponent(path.split("/")[2]);
      const existing = await ddb.send(new GetCommand({
        TableName: CHARACTERS_TABLE,
        Key: { character_id },
      }));
      if (!existing.Item) return response(404, { error: "Character not found" });
      if (existing.Item.owner_id === "system") return response(403, { error: "Cannot delete system character" });
      const gate = ownerGate(identity, ownerId, existing.Item);
      if (gate) return deny(gate);

      await ddb.send(new DeleteCommand({
        TableName: CHARACTERS_TABLE,
        Key: { character_id },
      }));
      return response(200, { message: "Character deleted" });
    }

    // ---- POST /devices ---- デバイス登録
    if (method === "POST" && path === "/devices") {
      const { device_id } = body;
      const owner_id = ownerOr("user_123");
      if (!device_id) return response(400, { error: "device_id is required" });
      // 本番（ログイン必須）では、登録済みの機器を別の利用者が自分のものにできない。持ち主が消してから登録し直す
      if (identity.auth === "user") {
        const existing = await ddb.send(new GetCommand({ TableName: DEVICES_TABLE, Key: { device_id } }));
        if (existing.Item && existing.Item.owner_id !== owner_id) {
          const gate = ownerGate(identity, ownerId, existing.Item);
          if (gate) return deny(gate);
        }
      }

      const now = new Date().toISOString();
      await ddb.send(new PutCommand({
        TableName: DEVICES_TABLE,
        Item: {
          device_id,
          owner_id,
          character_id: "default",
          device_name: "",
          created_at: now,
          last_seen: now,
        },
        // すでに存在する場合は created_at を上書きしない
        ConditionExpression: "attribute_not_exists(device_id)",
      })).catch(async (err) => {
        if (err.name === "ConditionalCheckFailedException") {
          // 登録済みなら last_seen と owner_id を更新
          await ddb.send(new UpdateCommand({
            TableName: DEVICES_TABLE,
            Key: { device_id },
            UpdateExpression: "SET last_seen = :t, owner_id = :o",
            ExpressionAttributeValues: { ":t": now, ":o": owner_id },
          }));
        } else {
          throw err;
        }
      });

      return response(200, { device_id, message: "Device registered" });
    }

    // ---- GET /devices ---- デバイス一覧取得（owner_id でフィルタ）
    if (method === "GET" && path === "/devices") {
      const owner_id = ownerId;
      if (!owner_id) return response(400, { error: "owner_id is required" });

      const result = await ddb.send(new ScanCommand({
        TableName: DEVICES_TABLE,
        FilterExpression: "owner_id = :o",
        ExpressionAttributeValues: { ":o": owner_id },
      }));
      return response(200, { devices: (result.Items ?? []).map(publicDeviceRow) }); // 鍵のハッシュは返さない
    }

    // ---- DELETE /devices/{device_id} ---- デバイス削除（所有者だけ。トークン無しのときも owner_id が必須。脅威モデル#2、2026-10-29）
    if (method === "DELETE" && path.startsWith("/devices/")) {
      const device_id = decodeURIComponent(path.split("/")[2]);
      const existing = await ddb.send(new GetCommand({
        TableName: DEVICES_TABLE,
        Key: { device_id },
      }));
      if (!existing.Item) return response(404, { error: "Device not found" });
      const gate = ownerGate(identity, ownerId, existing.Item, { requireClaim: true });
      if (gate) return deny(gate);

      await ddb.send(new DeleteCommand({
        TableName: DEVICES_TABLE,
        Key: { device_id },
      }));
      return response(200, { message: "Device deleted" });
    }

    // ---- GET /devices/{device_id} ---- デバイス取得
    if (method === "GET" && path.startsWith("/devices/")) {
      const device_id = decodeURIComponent(path.split("/")[2]);
      const result = await ddb.send(new GetCommand({
        TableName: DEVICES_TABLE,
        Key: { device_id },
      }));
      if (!result.Item) return response(404, { error: "Device not found" });
      const gate = ownerGate(identity, ownerId, result.Item);
      if (gate) return deny(gate);
      return response(200, publicDeviceRow(result.Item)); // 鍵のハッシュは返さない
    }

    // ---- PUT /devices/{device_id} ---- デバイス設定更新（character_id / device_name / backchannel_enabled / voice_barge_enabled / volume_level / stt_wait / fw_channel / fw_target）
    // fw_channel は OTA の配布チャネル（stable|beta）、fw_target は版の固定（空文字で解除）。docs/esp32-ota-settings-plan.md
    // volume_level は本体の音量の段階（low / mid / high）。倍率へ直すのは本体（基板やスピーカーで変わるため）
    // stt_wait は話し終わりの待ち（fast / normal / slow）。中身に直すのは鍵発行と会話の Lambda（backend/shared/device-settings.mjs）で、本体は次の会話から使う
    // voice_barge_enabled は声の割り込み（返答の途中で声で止める）。鍵発行 Lambda が本体へ返し、本体は起動時に読む
    if (method === "PUT" && path.startsWith("/devices/")) {
      const device_id = decodeURIComponent(path.split("/")[2]);
      const { character_id, device_name, backchannel_enabled, voice_barge_enabled, volume_level, stt_wait, fw_channel, fw_target } = body;
      const existing = await ddb.send(new GetCommand({ TableName: DEVICES_TABLE, Key: { device_id } }));
      if (!existing.Item) return response(404, { error: "Device not found" });
      const gate = ownerGate(identity, ownerId, existing.Item);
      if (gate) return deny(gate);

      const updates = ["last_seen = :t"];
      const removes = [];
      const vals = { ":t": new Date().toISOString() };
      if (character_id        !== undefined) { updates.push("character_id = :c");        vals[":c"] = character_id; }
      if (device_name         !== undefined) { updates.push("device_name = :n");         vals[":n"] = device_name; }
      if (backchannel_enabled !== undefined) { updates.push("backchannel_enabled = :b"); vals[":b"] = backchannel_enabled; }
      if (voice_barge_enabled !== undefined) {
        if (typeof voice_barge_enabled !== "boolean") return response(400, { error: "voice_barge_enabled must be a boolean" });
        updates.push("voice_barge_enabled = :vb"); vals[":vb"] = voice_barge_enabled;
      }
      if (volume_level !== undefined) {
        if (!["low", "mid", "high"].includes(volume_level)) return response(400, { error: "volume_level must be low, mid, or high" });
        updates.push("volume_level = :vl"); vals[":vl"] = volume_level;
      }
      if (stt_wait !== undefined) {
        if (!STT_WAITS.includes(stt_wait)) return response(400, { error: "stt_wait must be fast, normal, or slow" });
        updates.push("stt_wait = :sw"); vals[":sw"] = stt_wait;
      }
      if (fw_channel !== undefined) {
        if (fw_channel !== "stable" && fw_channel !== "beta") return response(400, { error: "fw_channel must be stable or beta" });
        updates.push("fw_channel = :fc"); vals[":fc"] = fw_channel;
      }
      if (fw_target !== undefined) {
        if (fw_target === "" || fw_target === null) removes.push("fw_target");
        else if (typeof fw_target !== "string" || !/^[A-Za-z0-9._-]{1,32}$/.test(fw_target)) return response(400, { error: "fw_target is invalid" });
        else { updates.push("fw_target = :ft"); vals[":ft"] = fw_target; }
      }
      if (updates.length === 1 && removes.length === 0) {
        return response(400, { error: "character_id, device_name, backchannel_enabled, voice_barge_enabled, volume_level, stt_wait, fw_channel, or fw_target is required" });
      }

      await ddb.send(new UpdateCommand({
        TableName: DEVICES_TABLE,
        Key: { device_id },
        UpdateExpression: "SET " + updates.join(", ") + (removes.length ? " REMOVE " + removes.join(", ") : ""),
        ExpressionAttributeValues: vals,
      }));
      return response(200, { device_id, message: "Device updated" });
    }

    // ---- GET /logs/sessions ---- セッション一覧取得
    if (method === "GET" && path === "/logs/sessions") {
      const ownerId  = ownerOr("user_123");
      const deviceId = event.queryStringParameters?.device_id ?? "app";
      const pk = `owner_id#${ownerId}#device_id#${deviceId}`;
      const result = await ddb.send(new QueryCommand({
        TableName: CHAT_LOGS_TABLE,
        KeyConditionExpression: "#pk = :pk",
        ExpressionAttributeNames: { "#pk": "owner_id#device_id" },
        ExpressionAttributeValues: { ":pk": pk },
        ScanIndexForward: true, // 古い順→最初のユーザーメッセージをタイトルに使う
      }));
      // session_id ごとに最初のユーザーメッセージをタイトルとして取得し、最終活動時刻でソート
      const sessionMap = new Map();
      for (const item of (result.Items ?? [])) {
        const sid = item.session_id;
        if (!sessionMap.has(sid)) {
          sessionMap.set(sid, {
            session_id: sid,
            first_message: item.role === "user" ? item.content : "",
            timestamp: item.timestamp,
            last_timestamp: item.timestamp,
          });
        } else {
          const entry = sessionMap.get(sid);
          if (!entry.first_message && item.role === "user") {
            entry.first_message = item.content;
          }
          entry.last_timestamp = item.timestamp;
        }
      }
      // 最終活動時刻が新しい順にソート
      const sessions = Array.from(sessionMap.values())
        .sort((a, b) => b.last_timestamp.localeCompare(a.last_timestamp));
      return response(200, { sessions });
    }

    // ---- GET /logs/messages ---- セッション内メッセージ取得
    if (method === "GET" && path === "/logs/messages") {
      const ownerId   = ownerOr("user_123");
      const deviceId  = event.queryStringParameters?.device_id  ?? "app";
      const sessionId = event.queryStringParameters?.session_id;
      if (!sessionId) return response(400, { error: "session_id is required" });
      const pk = `owner_id#${ownerId}#device_id#${deviceId}`;
      // 本文の行と、相槌の行（別の区画。区画キーの後ろに #bc、role: backchannel。backend/shared/backchannel.mjs）を時刻順に混ぜる。
      // 相槌の行は残す設定のときだけあり、セッション一覧（上の /logs/sessions）と日次の金額には出さない
      const [result, bcResult] = await Promise.all([pk, `${pk}#bc`].map((p) => ddb.send(new QueryCommand({
        TableName: CHAT_LOGS_TABLE,
        KeyConditionExpression: "#pk = :pk AND begins_with(#sk, :sk_prefix)",
        ExpressionAttributeNames: { "#pk": "owner_id#device_id", "#sk": "session_id#timestamp" },
        ExpressionAttributeValues: { ":pk": p, ":sk_prefix": `session_id#${sessionId}#` },
        ScanIndexForward: true,
      }))));
      const messages = [...(result.Items ?? []), ...(bcResult.Items ?? [])]
        .sort((a, b) => String(a.timestamp ?? "").localeCompare(String(b.timestamp ?? "")));
      // 相槌は話している途中に取りに行くので、相槌の行の時刻が、その発話の行の時刻より早いことがある。
      // 相槌のすぐ後ろ（10秒以内）に発話の行があれば、その発話に対する相槌なので後ろへ回す
      for (let i = 0; i + 1 < messages.length; i++) {
        const a = messages[i], b = messages[i + 1];
        if (a.role === "backchannel" && b.role === "user" && Date.parse(b.timestamp) - Date.parse(a.timestamp) < 10000) {
          messages[i] = b; messages[i + 1] = a; i++;
        }
      }
      return response(200, { messages });
    }

    // ---- GET /usage ---- 月次利用状況取得
    if (method === "GET" && path === "/usage") {
      const ownerId = ownerOr("user_123");
      // usage の日付は日本時間（2026-11-01から。それより前の行は UTC の日付のまま）
      const month   = event.queryStringParameters?.month ?? jstDate(new Date().toISOString()).slice(0, 7);

      // usageテーブルから該当月のレコードを取得
      const result = await ddb.send(new QueryCommand({
        TableName: USAGE_TABLE,
        KeyConditionExpression: "owner_id = :oid AND begins_with(#sk, :monthPrefix)",
        ExpressionAttributeNames: { "#sk": "date#device_id#api_type" },
        ExpressionAttributeValues: { ":oid": ownerId, ":monthPrefix": month },
      }));

      const items = result.Items ?? [];

      // 集計
      let totalCost = 0;
      const byApiType = {};   // { llm: { total: 0, daily: [...] }, tts: {...}, stt: {...} }
      const byDevice = {};    // { device_abc: { total: 0, llm: 0, tts: 0, stt: 0 }, ... }

      for (const item of items) {
        const sk = item["date#device_id#api_type"] ?? "";
        const parts = sk.split("#");
        const date = parts[0] ?? "";
        const deviceId = parts[1] ?? "";
        const apiType = parts[2] ?? "";
        const cost = Number(item.cost_jpy) || 0;

        totalCost += cost;

        // API種別ごと
        if (!byApiType[apiType]) byApiType[apiType] = { total: 0, daily: [] };
        byApiType[apiType].total += cost;
        byApiType[apiType].daily.push({
          date, device_id: deviceId, cost,
          provider: item.provider, model: item.model,
          tokens_in: item.tokens_in, tokens_out: item.tokens_out,
          tts_characters: item.tts_characters, stt_characters: item.stt_characters,
          requests: item.requests,
        });

        // デバイスごと
        if (!byDevice[deviceId]) byDevice[deviceId] = { total: 0 };
        byDevice[deviceId].total += cost;
        byDevice[deviceId][apiType] = (byDevice[deviceId][apiType] ?? 0) + cost;
      }

      // デバイス名を解決
      const deviceIds = Object.keys(byDevice).filter(id => id && id !== "app");
      for (const did of deviceIds) {
        try {
          const devResult = await ddb.send(new GetCommand({ TableName: DEVICES_TABLE, Key: { device_id: did } }));
          byDevice[did].device_name = devResult.Item?.device_name || null;
        } catch (e) {}
      }
      if (byDevice["app"]) byDevice["app"].device_name = "アプリ";

      // 為替レート
      let exchangeRate = null;
      try {
        const rateResult = await ddb.send(new GetCommand({
          TableName: EXCHANGE_RATES_TABLE,
          Key: { month, currency: "JPY" },
        }));
        exchangeRate = rateResult.Item ?? null;
      } catch (e) {
        console.error("[ExchangeRate] error:", e);
      }

      // 前払いポイントの残高（台帳の合計。段階1は引くだけで、0を下回っても止めない）
      let balanceJpy = null;
      try { balanceJpy = await getBalance(ownerId); } catch (e) { console.error("[Wallet] error:", e); }

      return response(200, {
        month,
        total_cost: Math.round(totalCost * 1000) / 1000,
        balance_jpy: balanceJpy == null ? null : Math.round(balanceJpy * 1000) / 1000,
        by_api_type: byApiType,
        by_device: byDevice,
        exchange_rate: exchangeRate,
      });
    }

    // ---- GET /usage/detail ---- 日次詳細（会話ごとのコスト）
    if (method === "GET" && path === "/usage/detail") {
      const ownerId  = ownerOr("user_123");
      const deviceId = event.queryStringParameters?.device_id;
      const date     = event.queryStringParameters?.date;
      if (!date) return response(400, { error: "date is required" });

      // device_id指定あり→そのデバイスのみ、省略→全デバイス
      let deviceIds = deviceId ? [deviceId] : [];
      if (!deviceId) {
        const usageResult = await ddb.send(new QueryCommand({
          TableName: USAGE_TABLE,
          KeyConditionExpression: "owner_id = :oid AND begins_with(#sk, :datePrefix)",
          ExpressionAttributeNames: { "#sk": "date#device_id#api_type" },
          ExpressionAttributeValues: { ":oid": ownerId, ":datePrefix": date },
        }));
        const devSet = new Set();
        for (const item of (usageResult.Items ?? [])) {
          const parts = (item["date#device_id#api_type"] ?? "").split("#");
          if (parts[1]) devSet.add(parts[1]);
        }
        deviceIds = devSet.size > 0 ? [...devSet] : ["app"];
      }

      // デバイス名を解決
      const deviceNameMap = { app: "アプリ" };
      for (const did of deviceIds.filter(d => d !== "app")) {
        try {
          const devResult = await ddb.send(new GetCommand({ TableName: DEVICES_TABLE, Key: { device_id: did } }));
          deviceNameMap[did] = devResult.Item?.device_name || did;
        } catch (e) { deviceNameMap[did] = did; }
      }

      // date は日本時間の日付。chat-logs・台帳の timestamp は UTC なので、その日の範囲で拾う
      const { start: dayStart, end: dayEnd } = jstDayRange(date);
      const allItems = [];
      for (const did of deviceIds) {
        const pk = `owner_id#${ownerId}#device_id#${did}`;
        const result = await ddb.send(new QueryCommand({
          TableName: CHAT_LOGS_TABLE,
          KeyConditionExpression: "#pk = :pk",
          ExpressionAttributeNames: { "#pk": "owner_id#device_id" },
          ExpressionAttributeValues: { ":pk": pk },
          ScanIndexForward: true,
        }));
        for (const item of (result.Items ?? [])) {
          if (item.timestamp >= dayStart && item.timestamp < dayEnd) allItems.push({ ...item, _device_id: did });
        }
      }
      allItems.sort((a, b) => (a.timestamp ?? "").localeCompare(b.timestamp ?? ""));
      const dayItems = allItems;

      // 単価キャッシュとレート取得
      await loadPricingCache();
      const month = date.slice(0, 7);
      let usdJpyRate = 150;
      try {
        const rateResult = await ddb.send(new GetCommand({
          TableName: EXCHANGE_RATES_TABLE,
          Key: { month, currency: "JPY" },
        }));
        usdJpyRate = Number(rateResult.Item?.rate) || 150;
      } catch (e) {}

      // 金額は台帳から（ref で chat-logs の返答の行と結ぶ）。台帳が無い古い行は chat-logs のコスト列、それも無ければ計算し直す
      // 読み上げと相槌は ref が無く、chat-logs にも行が無い。台帳の行だけで出す
      const ledgerByRef = new Map();
      const readAloudRows = [];
      const backchannelRows = [];
      for (const row of await listLedgerBetween(ownerId, dayStart, dayEnd)) {
        if (row.type !== "consume" || (deviceId && row.device_id !== deviceId)) continue;
        if (row.ref) ledgerByRef.set(`${row.device_id}|${row.ref}`, row);
        else if (row.source === "tts") readAloudRows.push(row);
        else if (row.source === "backchannel") backchannelRows.push(row);
      }

      // user→assistantペアで組み立て
      const conversations = [];
      let lastUserContent = null;
      for (const item of dayItems) {
        if (item.role === "user") {
          lastUserContent = item.content;
        } else if (item.role === "assistant") {
          const did = item._device_id ?? item.device_id ?? deviceId;
          const ledgerKey = `${did}|${item["session_id#timestamp"]}`;
          const ledgerRow = ledgerByRef.get(ledgerKey);
          const hasCost = item.cost_total != null;
          let stt, llm, tts, tool = null, total;
          if (ledgerRow) {
            ({ stt, llm, tts, tool, total } = costsFromLedger(ledgerRow));
            ledgerByRef.delete(ledgerKey);
          } else if (hasCost) {
            stt = { cost: item.cost_stt ?? 0, characters: lastUserContent?.length ?? 0 };
            llm = { cost: item.cost_llm ?? 0, tokens_in: item.llm_tokens_in, tokens_out: item.llm_tokens_out, provider: item.llm_provider, model: item.llm_model };
            tts = { cost: item.cost_tts ?? 0, characters: item.tts_input_units, provider: item.tts_provider, model: item.tts_provider };
            // ツール（外部有料API。2026-09-12以降のログのみ。無ければnull）
            if (Array.isArray(item.tool_usage) && item.tool_usage.length > 0) {
              tool = { cost: item.cost_tool ?? 0, items: item.tool_usage };
            }
            total = item.cost_total;
          } else {
            const costs = calcCostFromLog(item, lastUserContent, usdJpyRate);
            stt = costs.stt; llm = costs.llm; tts = costs.tts; total = costs.total;
          }
          conversations.push({
            timestamp: item.timestamp,
            session_id: item.session_id,
            device_id: item._device_id ?? item.device_id ?? deviceId,
            device_name: deviceNameMap[item._device_id ?? item.device_id ?? deviceId] ?? null,
            user_message: lastUserContent,
            assistant_message: item.content,
            character_id: item.character_id ?? "default",
            stt, llm, tts, tool, total,
          });
          lastUserContent = null;
        }
      }

      // 台帳にあって chat-logs に無いターン（文章だけ消えた。本番の会話保護で保持期間を付けたとき）も金額は出す
      for (const row of ledgerByRef.values()) {
        conversations.push({
          timestamp: row.timestamp,
          session_id: row.session_id,
          device_id: row.device_id,
          device_name: deviceNameMap[row.device_id] ?? null,
          user_message: null,
          assistant_message: null,
          character_id: row.character_id ?? "default",
          ...costsFromLedger(row),
        });
      }
      // 読み上げ（source: "tts"）。STT と LLM は使わないので null、キャラクターも無い。アプリは source を見て「読み上げ」と出す
      for (const row of readAloudRows) {
        conversations.push({
          timestamp: row.timestamp,
          session_id: null,
          source: "tts",
          device_id: row.device_id,
          device_name: deviceNameMap[row.device_id] ?? null,
          user_message: null,
          assistant_message: null,
          character_id: null,
          stt: null,
          llm: null,
          tts: { cost: row.cost_tts ?? 0, characters: row.tts_chars, provider: row.tts_provider, model: row.tts_provider },
          tool: null,
          total: -(Number(row.amount_jpy) || 0),
        });
      }
      // 相槌（source: "backchannel"。2026-11-28 から記録）。LLM と TTS だけで、文章は無い。アプリは source を見て「相槌」と出す
      for (const row of backchannelRows) {
        conversations.push({
          timestamp: row.timestamp,
          session_id: null,
          source: "backchannel",
          device_id: row.device_id,
          device_name: deviceNameMap[row.device_id] ?? null,
          user_message: null,
          assistant_message: null,
          character_id: row.character_id ?? "default",
          ...costsFromLedger(row),
          stt: null,
        });
      }
      conversations.sort((a, b) => (a.timestamp ?? "").localeCompare(b.timestamp ?? ""));

      return response(200, { date, conversations });
    }

    // ---- GET /custom-voices ---- クローンボイス一覧（ZakiCorp / Cartesia の system + 自分のカスタム）
    if (method === "GET" && path === "/custom-voices") {
      const userId = ownerId;
      if (!userId) return response(400, { error: "owner_id is required" });
      const result = await ddb.send(new ScanCommand({
        TableName: VOICES_TABLE,
        FilterExpression: "(provider = :p OR provider = :c) AND (owner_id = :system OR owner_id = :userId)",
        ExpressionAttributeValues: { ":p": "ZakiCorp", ":c": "Cartesia", ":system": "system", ":userId": userId },
      }));
      return response(200, { voices: sortVoices(result.Items ?? []) });
    }

    // ---- POST /custom-voices ---- カスタムボイス登録（provider: "ZakiCorp"（既定） | "Cartesia"）
    if (method === "POST" && path === "/custom-voices") {
      const { label, audio_base64, mime_type } = body;
      const owner_id = ownerId;
      if (!label || !audio_base64) return response(400, { error: "label and audio_base64 are required" });
      if (!owner_id) return response(400, { error: "owner_id is required" });
      const provider = body.provider === "Cartesia" ? "Cartesia" : "ZakiCorp";

      if (provider === "Cartesia") {
        // Cartesia Instant clone: 音声をそのまま送り、返ってきたボイスUUIDを vendor_id にする。
        // 元音声は持たない（2026-11-03。家族の声を預からないため。作り直し・移行は録り直しで行う）。
        const cartesiaKey = secret("CARTESIA_API_KEY");
        if (!cartesiaKey) return response(500, { error: "Cartesia not configured" });
        const mime = (mime_type || "audio/wav").toLowerCase();
        const ext = /mp3|mpeg|mpga/.test(mime) ? "mp3" : /ogg|oga/.test(mime) ? "ogg" : /flac/.test(mime) ? "flac" : /webm/.test(mime) ? "webm" : /wav/.test(mime) ? "wav" : null;
        if (!ext) return response(400, { error: `Cartesia does not accept ${mime}. Use wav / mp3 / ogg / flac.` });
        const audioBuf = Buffer.from(audio_base64, "base64");
        if (audioBuf.length > 16 * 1024 * 1024) return response(400, { error: "audio must be 16MB or smaller" });
        const voiceId = `${owner_id}_cartesia_${Date.now()}`;

        const form = new FormData();
        form.append("clip", new Blob([audioBuf], { type: mime }), `clip.${ext}`);
        form.append("name", `toytalker:${voiceId}`);
        form.append("language", "ja");
        form.append("description", `ToyTalker custom voice "${label}" (owner ${owner_id})`);
        const cr = await fetch("https://api.cartesia.ai/voices/clone", {
          method: "POST",
          headers: { "Authorization": `Bearer ${cartesiaKey}`, "Cartesia-Version": "2026-08-14" },
          body: form,
        });
        if (!cr.ok) {
          const errText = await cr.text();
          return response(502, { error: `Cartesia clone failed: ${cr.status} ${errText.slice(0, 300)}` });
        }
        const cv = await cr.json();
        if (!cv?.id) return response(502, { error: "Cartesia clone returned no voice id" });

        await ddb.send(new PutCommand({
          TableName: VOICES_TABLE,
          Item: {
            voice_id: voiceId,
            provider: "Cartesia",
            owner_id,
            vendor_id: cv.id,
            label,
            created_at: new Date().toISOString(),
          },
        }));
        console.log(`[CustomVoice] Cartesia registered: ${voiceId}, owner=${owner_id}, cartesia_id=${cv.id}, clip=${audioBuf.length}bytes`);
        return response(200, { voice_id: voiceId, label, provider: "Cartesia", vendor_id: cv.id });
      }

      const apiKey = secret("ZAKICORP_API_KEY");
      const baseUrl = process.env.ZAKICORP_TTS_URL;
      if (!apiKey || !baseUrl) return response(500, { error: "ZakiCorp TTS not configured" });

      const zakicorpHeaders = {
        "Authorization": `Bearer ${apiKey}`, "Content-Type": "application/json",
        // X-Zakicorp-Edge-Key: Cloudflareの拠点で検査する合言葉（WAFカスタムルール）。未設定なら送らない
        ...(secret("ZAKICORP_EDGE_KEY") ? { "X-Zakicorp-Edge-Key": secret("ZAKICORP_EDGE_KEY") } : {}),
      };

      if (body.engine === "voxcpm2") {
        // ZakiCorp のもう1つのエンジン（VoxCPM2）。同じホストの /vox 以下（docs/zakicorp-tts.md）。
        // サーバーは録音を手本の特徴量（と書き起こし）に変えて持ち、録音そのものは残さない。S3 にも置かない。
        // prompt_text は画面で読んでもらった文章。録音と合っていればそれを書き起こしに使い、違えばサーバーが聞き取る。
        const voiceId = `${owner_id}_vox_${Date.now()}`;
        const vr = await fetch(`${baseUrl}/vox/v1/speakers/register`, {
          method: "POST",
          headers: zakicorpHeaders,
          body: JSON.stringify({ name: voiceId, audio_base64, mime_type: mime_type || "audio/wav",
                                 ...(typeof body.prompt_text === "string" && body.prompt_text ? { prompt_text: body.prompt_text.slice(0, 400) } : {}) }),
        });
        if (!vr.ok) {
          const errText = await vr.text();
          // 短すぎる・声が聞き取れない（400）は利用者が録り直せば直るので、そのまま 400 で返す
          return response(vr.status === 400 ? 400 : 502, { error: `Voice registration failed: ${errText.slice(0, 300)}` });
        }
        const vres = await vr.json();
        await ddb.send(new PutCommand({
          TableName: VOICES_TABLE,
          Item: {
            voice_id: voiceId,
            provider: "ZakiCorp",
            engine: "voxcpm2",
            owner_id,
            vendor_id: `vox:${voiceId}`, // "vox:" は backend/shared/tts-pcm.mjs の zakicorpTarget が読む
            label,
            created_at: new Date().toISOString(),
          },
        }));
        console.log(`[CustomVoice] VoxCPM2 registered: ${voiceId}, owner=${owner_id}, clip=${vres.duration_s}s, used_prompt_text=${vres.used_prompt_text}, ${vres.registration_time_ms}ms`);
        return response(200, { voice_id: voiceId, label, provider: "ZakiCorp", engine: "voxcpm2" });
      }

      const voiceId = `${owner_id}_${Date.now()}`;

      // APIサーバーでembedding抽出
      const ttsResp = await fetch(`${baseUrl}/v1/speakers/register`, {
        method: "POST",
        headers: zakicorpHeaders,
        body: JSON.stringify({ name: voiceId, audio_base64, mime_type: mime_type || "audio/wav" }),
      });
      if (!ttsResp.ok) {
        const errText = await ttsResp.text();
        return response(502, { error: `Embedding extraction failed: ${errText}` });
      }
      const result = await ttsResp.json();

      // S3に.pt保存
      const ptBuffer = Buffer.from(result.embedding_base64, "base64");
      await s3.send(new PutObjectCommand({
        Bucket: SPEAKERS_BUCKET,
        Key: `${owner_id}/speaker_${voiceId}.pt`,
        Body: ptBuffer,
        ContentType: "application/octet-stream",
      }));

      // DynamoDB登録
      await ddb.send(new PutCommand({
        TableName: VOICES_TABLE,
        Item: {
          voice_id: voiceId,
          provider: "ZakiCorp",
          owner_id,
          vendor_id: voiceId,
          label,
          created_at: new Date().toISOString(),
        },
      }));

      console.log(`[CustomVoice] Registered: ${voiceId}, owner=${owner_id}, pt=${ptBuffer.length}bytes, extraction=${result.extraction_time_ms}ms`);
      return response(200, { voice_id: voiceId, label, extraction_time_ms: result.extraction_time_ms });
    }

    // ---- PUT /custom-voices/{voice_id} ---- カスタムボイス更新（ラベル変更）
    if (method === "PUT" && path.startsWith("/custom-voices/")) {
      const voiceId = decodeURIComponent(path.split("/")[2]);
      const { label } = body;
      if (!label) return response(400, { error: "label is required" });

      const existing = await ddb.send(new GetCommand({
        TableName: VOICES_TABLE,
        Key: { voice_id: voiceId },
      }));
      if (!existing.Item) return response(404, { error: "Voice not found" });
      if (existing.Item.owner_id === "system") return response(403, { error: "Cannot edit system voice" });
      const gate = ownerGate(identity, ownerId, existing.Item);
      if (gate) return deny(gate);

      await ddb.send(new UpdateCommand({
        TableName: VOICES_TABLE,
        Key: { voice_id: voiceId },
        UpdateExpression: "SET #l = :l",
        ExpressionAttributeNames: { "#l": "label" },
        ExpressionAttributeValues: { ":l": label },
      }));

      return response(200, { voice_id: voiceId, label });
    }

    // ---- DELETE /custom-voices/{voice_id} ---- カスタムボイス削除
    if (method === "DELETE" && path.startsWith("/custom-voices/")) {
      const voiceId = decodeURIComponent(path.split("/")[2]);

      const existing = await ddb.send(new GetCommand({
        TableName: VOICES_TABLE,
        Key: { voice_id: voiceId },
      }));
      if (!existing.Item) return response(404, { error: "Voice not found" });
      if (existing.Item.owner_id === "system") return response(403, { error: "Cannot delete system voice" });
      const gate = ownerGate(identity, ownerId, existing.Item);
      if (gate) return deny(gate);

      const rowOwnerId = existing.Item.owner_id;

      if (existing.Item.provider === "Cartesia") {
        // Cartesia側のボイスも消す（無ければ無視）。控えの音声もS3から削除
        const cartesiaKey = secret("CARTESIA_API_KEY");
        if (cartesiaKey && existing.Item.vendor_id) {
          const dr = await fetch(`https://api.cartesia.ai/voices/${existing.Item.vendor_id}`, {
            method: "DELETE",
            headers: { "Authorization": `Bearer ${cartesiaKey}`, "Cartesia-Version": "2026-08-14" },
          });
          if (!dr.ok && dr.status !== 404) return response(502, { error: `Cartesia delete failed: ${dr.status}` });
        }
        if (existing.Item.sample_key) {
          await s3.send(new DeleteObjectCommand({ Bucket: SPEAKERS_BUCKET, Key: existing.Item.sample_key }));
        }
      } else if (existing.Item.engine === "voxcpm2") {
        // ZakiCorp（VoxCPM2）: サーバーが持っている手本の特徴量を消す（無ければ無視）。S3 には何も置いていない
        const apiKey = secret("ZAKICORP_API_KEY");
        const baseUrl = process.env.ZAKICORP_TTS_URL;
        if (!apiKey || !baseUrl) return response(500, { error: "ZakiCorp TTS not configured" });
        let dr;
        try {
          dr = await fetch(`${baseUrl}/vox/v1/speakers/${encodeURIComponent(voiceId)}`, {
            method: "DELETE",
            headers: { "Authorization": `Bearer ${apiKey}`,
                       ...(secret("ZAKICORP_EDGE_KEY") ? { "X-Zakicorp-Edge-Key": secret("ZAKICORP_EDGE_KEY") } : {}) },
          });
        } catch (e) {
          return response(502, { error: "ZakiCorp TTS is unreachable; the voice was not deleted" });
        }
        // 声のデータが残ったまま一覧から消えないよう、サーバー側で消せなかったら行も残す
        if (!dr.ok && dr.status !== 404) return response(502, { error: `ZakiCorp delete failed: ${dr.status}` });
      } else {
        // ZakiCorp: S3の embedding を削除
        await s3.send(new DeleteObjectCommand({
          Bucket: SPEAKERS_BUCKET,
          Key: `${rowOwnerId}/speaker_${voiceId}.pt`,
        }));
      }

      // DynamoDBから削除
      await ddb.send(new DeleteCommand({
        TableName: VOICES_TABLE,
        Key: { voice_id: voiceId },
      }));

      console.log(`[CustomVoice] Deleted: ${voiceId}`);
      return response(200, { message: `Voice '${voiceId}' deleted` });
    }

    return response(404, { error: "Not found" });
  }
}
