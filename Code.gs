/**
 * ============================================================================
 * 草漯國小校內英語檢定練習系統 - 後端 API (Google Apps Script)
 * ============================================================================
 * 綁定試算表：校內英檢資料
 * Spreadsheet ID：1f03gQn1CuHA0tREAvhSv3ivNrdUyA9QK9bud5Nt1O3o
 *
 * 部署架構：獨立靜態前端 (GitHub Pages / Cloudflare Pages) + GAS JSON API
 * - 前端透過 fetch() 以 POST + Content-Type: text/plain;charset=utf-8 呼叫 doPost()
 *   （屬於 CORS simple request，避免 GAS 不支援 OPTIONS preflight 的問題）
 * - 支援簽章 Session Token 驗證，防止未授權呼叫竄改或刪除他人紀錄
 * - 寫入與刪除皆使用 LockService，避免全班同時作答造成列索引錯位
 * - 同時向下相容 google.script.run 直接呼叫模式
 *
 * 【部署設定提醒】
 * 部署 > 新增部署 > 類型選擇「網頁應用程式」
 * - 執行身分：我（擁有試算表編輯權限之帳號）
 * - 誰可以存取：所有人（不需登入 Google 帳號即可存取，徹底解決跨帳號問題）
 * ============================================================================
 */

const SPREADSHEET_ID = '1f03gQn1CuHA0tREAvhSv3ivNrdUyA9QK9bud5Nt1O3o';

const SHEET_STUDENTS = '學生資料';
const SHEET_PRACTICE = '練習紀錄';
const SHEET_MOCK = '模擬試題紀錄';

const TIMEZONE = 'Asia/Taipei';
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000; // Session token 有效期限：12 小時
const SECRET_PROP_KEY = 'CAOTA_API_HMAC_SECRET';

const PRACTICE_HEADERS = [
  '時間戳記', '學號', '班級', '姓名', '檢定級別',
  '練習類型', '題目/目標', '作答結果/發音分數', '是否通過'
];

const MOCK_HEADERS = [
  '時間戳記', '學號', '班級', '姓名', '檢定級別',
  '答對題數', '總題數', '正確率', '是否通過(>=90%)'
];

// ============================================================================
// HTTP 入口點 (doGet / doPost)
// ============================================================================

/**
 * GET 入口：
 * - ?action=ping：API 健康檢查（回傳 JSON）
 * - 未帶 action：若同專案內有 Index.html 則回傳頁面，否則回傳 API 狀態 JSON
 */
function doGet(e) {
  const action = (e && e.parameter && e.parameter.action) ? String(e.parameter.action).trim() : '';

  if (action === 'ping') {
    return jsonResponse({
      success: true,
      service: '草漯國小校內英語檢定練習系統 API',
      version: '2.0.0',
      timestamp: formatNow()
    });
  }

  // 若僅部署純後端 API（未在 GAS 專案內放 Index.html），回傳 JSON 狀態而非拋出錯誤
  try {
    return HtmlService.createTemplateFromFile('Index')
      .evaluate()
      .setTitle('草漯國小校內英語檢定練習系統')
      .addMetaTag('viewport', 'width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no')
      .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
  } catch (_err) {
    return jsonResponse({
      success: true,
      service: '草漯國小校內英語檢定練習系統 API',
      mode: 'API-only',
      message: '後端 API 運作正常，請透過獨立前端網址開啟練習系統。',
      timestamp: formatNow()
    });
  }
}

/**
 * POST 入口：處理獨立前端送來的 JSON API 請求
 * 前端請使用 Content-Type: text/plain;charset=utf-8 以避免 CORS preflight (OPTIONS)
 * 請求格式：{ "action": "login" | "savePractice" | "saveMock" | "getRecords" | "clearRecords", "payload": {...}, "token": "..." }
 */
function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return jsonResponse({ success: false, message: '缺少請求內容 (Empty body)' });
    }

    let req;
    try {
      req = JSON.parse(e.postData.contents);
    } catch (_parseErr) {
      return jsonResponse({ success: false, message: '無效的 JSON 請求格式' });
    }

    const action = String(req.action || '').trim();
    const payload = req.payload || {};
    const token = String(req.token || '').trim();

    if (action === 'ping') {
      return jsonResponse({ success: true, timestamp: formatNow() });
    }

    if (action === 'login') {
      return jsonResponse(loginStudent(payload.studentId, payload.password));
    }

    // 以下操作皆需驗證 Session Token，確保只能讀寫與清除「本人」紀錄
    const verifiedStudentId = verifySessionToken(token);
    if (!verifiedStudentId) {
      return jsonResponse({
        success: false,
        code: 'AUTH_EXPIRED',
        message: '登入階段已逾時或無效，請重新登入！'
      });
    }

    switch (action) {
      case 'savePractice':
        return jsonResponse(savePracticeRecord({
          studentId: verifiedStudentId,
          className: payload.className,
          name: payload.name,
          level: payload.level,
          practiceType: payload.practiceType,
          target: payload.target,
          result: payload.result,
          passed: Boolean(payload.passed)
        }));

      case 'saveMock':
        return jsonResponse(saveMockRecord({
          studentId: verifiedStudentId,
          className: payload.className,
          name: payload.name,
          level: payload.level,
          correctCount: Number(payload.correctCount),
          totalCount: Number(payload.totalCount)
        }));

      case 'getRecords':
        return jsonResponse(getStudentRecords(verifiedStudentId));

      case 'clearRecords':
        return jsonResponse(clearStudentRecords(verifiedStudentId));

      default:
        return jsonResponse({ success: false, message: '未知的 API 操作：' + action });
    }
  } catch (err) {
    return jsonResponse({ success: false, message: '伺服器錯誤：' + err.message });
  }
}

/**
 * 包裝標準 JSON 回應（GAS Web App 會自動附帶適當的跨網域標頭）
 */
function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

// ============================================================================
// 試算表與工具函式
// ============================================================================

function getSpreadsheet() {
  return SpreadsheetApp.openById(SPREADSHEET_ID);
}

function formatNow() {
  return Utilities.formatDate(new Date(), TIMEZONE, 'yyyy/MM/dd HH:mm:ss');
}

function formatCellTime(val) {
  if (val instanceof Date) {
    return Utilities.formatDate(val, TIMEZONE, 'yyyy/MM/dd HH:mm');
  }
  return String(val || '');
}

/**
 * 防止 Google Sheets 公式注入（若字串以 = + - @ 開頭，加上前置空白或單引號保護）
 */
function sanitizeSheetValue(val) {
  const s = String(val === undefined || val === null ? '' : val);
  if (/^[=+\-@]/.test(s)) {
    return "'" + s;
  }
  return s;
}

/**
 * 取得或初始化 HMAC 簽章密鑰（存於 ScriptProperties）
 */
function getHmacSecret() {
  const props = PropertiesService.getScriptProperties();
  let secret = props.getProperty(SECRET_PROP_KEY);
  if (!secret) {
    secret = Utilities.getUuid() + '-' + Utilities.getUuid();
    props.setProperty(SECRET_PROP_KEY, secret);
  }
  return secret;
}

function signText(text) {
  const sigBytes = Utilities.computeHmacSha256Signature(text, getHmacSecret());
  return Utilities.base64EncodeWebSafe(sigBytes);
}

/**
 * 產生 Session Token（格式：base64(studentId|exp).signature）
 */
function createSessionToken(studentId) {
  const exp = Date.now() + TOKEN_TTL_MS;
  const body = Utilities.base64EncodeWebSafe(String(studentId) + '|' + String(exp));
  const sig = signText(body);
  return body + '.' + sig;
}

/**
 * 驗證 Session Token，成功回傳 studentId，失敗回傳 null
 */
function verifySessionToken(token) {
  if (!token || token.indexOf('.') === -1) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;

  const body = parts[0];
  const sig = parts[1];
  const expectedSig = signText(body);
  if (sig !== expectedSig) return null;

  try {
    const decoded = Utilities.newBlob(Utilities.base64DecodeWebSafe(body)).getDataAsString('UTF-8');
    const sepIdx = decoded.lastIndexOf('|');
    if (sepIdx === -1) return null;
    const studentId = decoded.substring(0, sepIdx);
    const exp = Number(decoded.substring(sepIdx + 1));
    if (!studentId || !exp || Date.now() > exp) return null;
    return studentId;
  } catch (_e) {
    return null;
  }
}

// ============================================================================
// 核心業務邏輯（同時支援 doPost 與 google.script.run）
// ============================================================================

/**
 * 1. 學生登入驗證
 * 工作表：學生資料
 * 欄位：班級, 座號, 姓名, 學號, 密碼
 */
function loginStudent(studentId, password) {
  try {
    const inputId = String(studentId || '').trim();
    const inputPwd = String(password || '').trim();
    if (!inputId || !inputPwd) {
      return { success: false, message: '請輸入學號與密碼！' };
    }

    const ss = getSpreadsheet();
    const sheet = ss.getSheetByName(SHEET_STUDENTS);
    if (!sheet) {
      return { success: false, message: '找不到「學生資料」工作表，請聯絡管理者。' };
    }

    // 使用 getDisplayValues() 避免前導零或數字格式化差異
    const data = sheet.getDataRange().getDisplayValues();
    for (let i = 1; i < data.length; i++) {
      const row = data[i];
      const cls = String(row[0] || '').trim();
      const seat = String(row[1] || '').trim();
      const name = String(row[2] || '').trim();
      const id = String(row[3] || '').trim();
      const pwd = String(row[4] || '').trim();

      if (id === inputId && pwd === inputPwd) {
        return {
          success: true,
          token: createSessionToken(id),
          user: {
            className: cls,
            seat: seat,
            name: name,
            studentId: id
          }
        };
      }
    }
    return { success: false, message: '學號或密碼錯誤，請再試一次！' };
  } catch (e) {
    return { success: false, message: '系統錯誤：' + e.message };
  }
}

/**
 * 2. 寫入練習紀錄
 * 工作表：練習紀錄
 * 欄位：時間戳記, 學號, 班級, 姓名, 檢定級別, 練習類型, 題目/目標, 作答結果/發音分數, 是否通過
 */
function savePracticeRecord(record) {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(15000);
    const ss = getSpreadsheet();
    let sheet = ss.getSheetByName(SHEET_PRACTICE);
    if (!sheet) {
      sheet = ss.insertSheet(SHEET_PRACTICE);
      sheet.appendRow(PRACTICE_HEADERS);
    }

    const timestamp = formatNow();
    sheet.appendRow([
      timestamp,
      String(record.studentId || '').trim(),
      sanitizeSheetValue(record.className),
      sanitizeSheetValue(record.name),
      sanitizeSheetValue(record.level),
      sanitizeSheetValue(record.practiceType),
      sanitizeSheetValue(record.target),
      sanitizeSheetValue(record.result),
      record.passed ? 'Y' : 'N'
    ]);

    return { success: true, timestamp: timestamp };
  } catch (e) {
    return { success: false, message: '寫入練習紀錄失敗：' + e.message };
  } finally {
    try { lock.releaseLock(); } catch (_ignore) {}
  }
}

/**
 * 3. 寫入模擬試題紀錄
 * 工作表：模擬試題紀錄
 * 欄位：時間戳記, 學號, 班級, 姓名, 檢定級別, 答對題數, 總題數, 正確率, 是否通過(>=90%)
 */
function saveMockRecord(record) {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(15000);
    const ss = getSpreadsheet();
    let sheet = ss.getSheetByName(SHEET_MOCK);
    if (!sheet) {
      sheet = ss.insertSheet(SHEET_MOCK);
      sheet.appendRow(MOCK_HEADERS);
    }

    const total = Number(record.totalCount) || 20;
    const correct = Math.max(0, Math.min(total, Number(record.correctCount) || 0));
    const accuracy = Math.round((correct / total) * 100);
    const passed = accuracy >= 90 ? 'Y' : 'N';
    const timestamp = formatNow();

    sheet.appendRow([
      timestamp,
      String(record.studentId || '').trim(),
      sanitizeSheetValue(record.className),
      sanitizeSheetValue(record.name),
      sanitizeSheetValue(record.level),
      correct,
      total,
      accuracy + '%',
      passed
    ]);

    return {
      success: true,
      timestamp: timestamp,
      accuracy: accuracy,
      passed: passed === 'Y'
    };
  } catch (e) {
    return { success: false, message: '寫入模擬試題紀錄失敗：' + e.message };
  } finally {
    try { lock.releaseLock(); } catch (_ignore) {}
  }
}

/**
 * 4. 讀取該名學生的練習與模擬試題紀錄（各取最新 50 筆）
 */
function getStudentRecords(studentId) {
  try {
    const ss = getSpreadsheet();
    const targetId = String(studentId || '').trim();
    const practiceRecords = [];
    const mockRecords = [];

    const pSheet = ss.getSheetByName(SHEET_PRACTICE);
    if (pSheet && pSheet.getLastRow() > 1) {
      const pData = pSheet.getDataRange().getValues();
      for (let i = 1; i < pData.length; i++) {
        if (String(pData[i][1]).trim() === targetId) {
          practiceRecords.push({
            time: formatCellTime(pData[i][0]),
            level: String(pData[i][4] || ''),
            type: String(pData[i][5] || ''),
            target: String(pData[i][6] || ''),
            result: String(pData[i][7] || ''),
            passed: String(pData[i][8] || '')
          });
        }
      }
    }

    const mSheet = ss.getSheetByName(SHEET_MOCK);
    if (mSheet && mSheet.getLastRow() > 1) {
      const mData = mSheet.getDataRange().getValues();
      for (let i = 1; i < mData.length; i++) {
        if (String(mData[i][1]).trim() === targetId) {
          mockRecords.push({
            time: formatCellTime(mData[i][0]),
            level: String(mData[i][4] || ''),
            correct: Number(mData[i][5]) || 0,
            total: Number(mData[i][6]) || 20,
            accuracy: String(mData[i][7] || '0%'),
            passed: String(mData[i][8] || '')
          });
        }
      }
    }

    return {
      success: true,
      totalPracticeCount: practiceRecords.length,
      totalMockCount: mockRecords.length,
      practice: practiceRecords.reverse().slice(0, 50),
      mock: mockRecords.reverse().slice(0, 50)
    };
  } catch (e) {
    return { success: false, message: '讀取紀錄失敗：' + e.message };
  }
}

/**
 * 5. 清除該名學生的所有練習紀錄與模擬試題紀錄（直接從 Google Sheet 刪除該生歷史列）
 * 優化：將相鄰符合列合併後由下往上批次 deleteRows，速度更快且加上 LockService 避免併發衝突
 */
function clearStudentRecords(studentId) {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
    const ss = getSpreadsheet();
    const targetId = String(studentId || '').trim();
    let deletedCount = 0;

    [SHEET_PRACTICE, SHEET_MOCK].forEach(function(sheetName) {
      const sheet = ss.getSheetByName(sheetName);
      if (!sheet || sheet.getLastRow() <= 1) return;

      const data = sheet.getDataRange().getValues();
      const matchedRows = [];
      for (let i = 1; i < data.length; i++) {
        if (String(data[i][1]).trim() === targetId) {
          matchedRows.push(i + 1); // 1-based sheet row index
        }
      }

      if (matchedRows.length === 0) return;

      // 由大到小將連續列區段合併後呼叫 deleteRows，減少 API 次數
      let idx = matchedRows.length - 1;
      while (idx >= 0) {
        let rangeEnd = matchedRows[idx];
        let rangeStart = rangeEnd;
        while (idx > 0 && matchedRows[idx - 1] === rangeStart - 1) {
          idx--;
          rangeStart = matchedRows[idx];
        }
        const count = rangeEnd - rangeStart + 1;
        sheet.deleteRows(rangeStart, count);
        deletedCount += count;
        idx--;
      }
    });

    return { success: true, deletedCount: deletedCount };
  } catch (e) {
    return { success: false, message: '清除紀錄失敗：' + e.message };
  } finally {
    try { lock.releaseLock(); } catch (_ignore) {}
  }
}
