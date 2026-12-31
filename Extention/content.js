if (window.ASSISTANT_CONTENT_SCRIPT_LOADED) {
  console.log("[Assistant] Content script already loaded. Skipping.");
} else {
  window.ASSISTANT_CONTENT_SCRIPT_LOADED = true;

  let currentActiveTextarea = null;
  let suggestionPanel = null;
  let assistantOverlay = null;
  let typingTimer;
  let cachedConfig = null;
  let forceAllowSend = false;
  let userSavedPosition = null;
  let userSavedMacroPosition = null;
  let userSavedMacroSize = null;
  let userMacroHotkey = { altKey: true, ctrlKey: false, shiftKey: false, code: 'KeyM', label: 'Alt + M' };
  let userSavedSize = null;
  let userSavedOpacity = 1.0;
  let isMinimized = false;
  let sessionPronounPrefs = {}; // Store selected pronoun per sessionKey
  let macroSearchOverlay = null;
  let macroFullPreview = null;
  let macroHideTimer = null;
  let suggestionHideTimer = null;
  let isPanelHovered = false;
  let currentAnalysis = null; // Track current analysis for hover re-triggering

  // Cache danh tính nhân viên CS từ Macro/Extension storage
  let cachedCSUser = { name: "CS_Unknown", group: "Group_Default", account: "CS", userId: null };

  function refreshCachedCSUser() {
    try {
      chrome.storage.sync.get(['macroUser', 'macroUsername', 'username'], (data) => {
        if (data.macroUser && data.macroUser.username) {
          cachedCSUser = {
            name: data.macroUser.fullName || data.macroUser.username,
            account: data.macroUser.username,
            group: data.macroUser.team || "Group_Default",
            userId: data.macroUser.id || null
          };
        } else if (data.macroUsername) {
          cachedCSUser = {
            name: data.macroUsername,
            account: data.macroUsername,
            group: "Group_Default",
            userId: null
          };
        } else if (data.username) {
          cachedCSUser = {
            name: data.username,
            account: data.username,
            group: "Group_Default",
            userId: null
          };
        }
      });
    } catch (e) {}
  }
  refreshCachedCSUser();
  try {
    chrome.storage.onChanged.addListener((changes, namespace) => {
      if (namespace === 'sync' && (changes.macroUser || changes.macroUsername || changes.username)) {
        refreshCachedCSUser();
      }
      if (namespace === 'sync' && changes.macroHotkey && changes.macroHotkey.newValue?.code) {
        userMacroHotkey = changes.macroHotkey.newValue;
      }
    });
  } catch (e) {}

  /**
   * Helper to replace pronouns while preserving case
   * Target pronouns: anh/chị, anh chị, anh, chị
   */
  function translatePronouns(text, target) {
    if (!text || !target) return text;
    // Map of target to normalized value
    const replacement = target === "anh/chị" ? "anh/chị" : target.toLowerCase();

    // Improved Regex: Unicode-aware matching for Vietnamese characters
    // Matches compounds like "anh/chị" first, then individual pronouns
    const regex = /(?<!\p{L})(anh[\s/]+chị|anh\s+chị|anh|chị)(?!\p{L})/giu;


    return text.replace(regex, (match) => {
      // 1. ALL CAPS
      if (match === match.toUpperCase() && match.length > 1) {
        return replacement.toUpperCase();
      }
      // 2. Capitalized (Sentence case)
      if (match[0] === match[0].toUpperCase()) {
        return replacement.charAt(0).toUpperCase() + replacement.slice(1);
      }
      // 3. Lowercase
      return replacement;
    });
  }

  /**
   * Helper to get text from either a textarea or a contenteditable element
   */
  function getChatText(el) {
    if (!el) return "";
    return el.tagName === "TEXTAREA" ? el.value : el.innerText;
  }

  /**
   * Helper to set text to either a textarea or a contenteditable element
   */
  function setChatText(el, text) {
    if (!el) return;
    if (el.tagName === "TEXTAREA") {
      el.value = text;
    } else {
      el.innerText = text;
    }
    // Dispatch input event for both types
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }



  // Load saved position and state
  chrome.storage.sync.get(['assistantPanelPos', 'macroPanelPos', 'macroPanelSize', 'macroHotkey', 'assistantPanelMinimized', 'assistantPanelSize', 'assistantPanelOpacity'], (data) => {
    if (data.assistantPanelPos) userSavedPosition = data.assistantPanelPos;
    if (data.macroPanelPos) userSavedMacroPosition = data.macroPanelPos;
    if (data.macroPanelSize) userSavedMacroSize = data.macroPanelSize;
    if (data.macroHotkey && data.macroHotkey.code) userMacroHotkey = data.macroHotkey;
    if (data.assistantPanelMinimized) isMinimized = data.assistantPanelMinimized;
    if (data.assistantPanelSize) userSavedSize = data.assistantPanelSize;
    if (data.assistantPanelOpacity !== undefined) userSavedOpacity = data.assistantPanelOpacity;
  });

  function makeDraggable(el, handleSelector, storageKey = 'assistantPanelPos') {
    const handle = el.querySelector(handleSelector);
    if (!handle) return;

    let pos1 = 0, pos2 = 0, pos3 = 0, pos4 = 0;

    handle.onmousedown = (e) => {
      if (document.activeElement?.tagName === "INPUT" || document.activeElement?.tagName === "TEXTAREA") return;
      e = e || window.event;
      // Don't drag if clicking buttons or inputs (like the opacity slider)
      if (e.target.tagName === "BUTTON" || e.target.tagName === "INPUT") return;

      e.preventDefault();
      pos3 = e.clientX;
      pos4 = e.clientY;
      document.onmouseup = () => {
        document.onmouseup = null;
        document.onmousemove = null;
        el.classList.remove("assistant-dragging");
        // Save position
        const newPos = { top: el.style.top, left: el.style.left };
        if (storageKey === 'assistantPanelPos') userSavedPosition = newPos;
        else userSavedMacroPosition = newPos;

        chrome.storage.sync.set({ [storageKey]: newPos });
      };
      document.onmousemove = (e) => {
        e = e || window.event;
        e.preventDefault();
        pos1 = pos3 - e.clientX;
        pos2 = pos4 - e.clientY;
        pos3 = e.clientX;
        pos4 = e.clientY;
        el.style.top = (el.offsetTop - pos2) + "px";
        el.style.left = (el.offsetLeft - pos1) + "px";
        el.style.transform = "none";
        el.classList.add("assistant-dragging");
      };
    };
  }

  let compiledData = {
    brands: null,
    marketplaces: null,
    typoLookup: {},
    macroExclusions: {}, // [Removed or Decoupled]
    allBrandsSet: new Set(), // Set of superCleaned brand names
    categoryMap: {},      // Mapping: categoryId -> { name, parentId }
    brandPlatformMap: {}  // Admin Brand-to-Platform Mapping lookup dictionary
  };

  const MACRO_API_BASE_URL = "https://macro.beegadget.net/api";

  const doneTypingInterval = 400;



  // ---------- REPORTING SYSTEM ----------
  const REPORT_KEY = "assistant_quality_logs";

  function reportQualityAction(actionType, detail = {}) {
    // Always fetch latest username from sync storage or cached config
    chrome.storage.sync.get(['username'], (sync) => {
      const accountName = (sync.username || cachedConfig?.username || "GUEST").toUpperCase();
      const context = getCurrentContext();
      const csUser = getCurrentCSUser();

      const logEntry = {
        timestamp: new Date().toISOString(),
        account: accountName,
        user: accountName,
        group: csUser.group,
        brand: context.currentBrand,
        platform: context.currentMarketplace,
        customerId: context.customerId,
        action: actionType,
        details: detail,
        url: window.location.href
      };

      console.log("[Assistant Report] Recording action:", logEntry);

      chrome.runtime.sendMessage({ action: "SAVE_QUALITY_LOG", data: logEntry }, (response) => {
        if (chrome.runtime.lastError) {
          console.warn("[Report] Background current unreachable for server logging:", chrome.runtime.lastError);
        } else {
          console.log("[Report] Server sync attempted:", response);
        }
      });

      chrome.storage.local.get(REPORT_KEY, (data) => {
        const logs = data[REPORT_KEY] || [];
        logs.push(logEntry);
        chrome.storage.local.set({ [REPORT_KEY]: logs.slice(-500) });
      });
    });
  }

  function getCurrentCSUser() {
    let name = "CS_Unknown";
    let group = "Group_Default";
    let account = "";
    let userId = null;

    const userSelectors = [
      ".user-profile-name",
      ".account-name",
      ".username",
      ".user-name",
      ".user__name",
      ".profile-name",
      ".header-profile__name",
      ".navbar-user-name",
      ".user-full-name",
      ".current-user",
      ".name-account",
      ".header-user .name",
      ".user-info .name",
      ".avatar-info .name"
    ];
    let userEl = null;
    for (const sel of userSelectors) {
      const el = document.querySelector(sel);
      if (el && el.textContent.trim()) {
        userEl = el;
        break;
      }
    }

    if (userEl) {
      let raw = userEl.textContent.trim().replace(/\s+/g, ' ');
      if (raw.startsWith("CS:")) {
        const match = raw.match(/CS:\s*([^(]+)(?:\(([^)]+)\))?/);
        if (match) {
          name = match[1].trim();
          if (match[2]) group = match[2].trim();
        } else {
          name = raw.replace("CS:", "").trim();
        }
      } else {
        name = raw;
      }
    }

    if (name === "CS_Unknown") {
      try {
        for (const k of ['user', 'profile', 'currentUser', 'auth_user', 'account']) {
          const item = localStorage.getItem(k);
          if (item) {
            const parsed = JSON.parse(item);
            const foundName = parsed.fullName || parsed.name || parsed.username || parsed.email;
            if (foundName && typeof foundName === 'string') {
              name = foundName.trim();
              if (parsed.username) account = parsed.username;
              if (parsed.team || parsed.group) group = parsed.team || parsed.group;
              break;
            }
          }
        }
      } catch (e) {}
    }

    if (name === "CS_Unknown" && cachedCSUser.name !== "CS_Unknown") {
      name = cachedCSUser.name;
    }
    if (!account && cachedCSUser.account && cachedCSUser.account !== "CS") {
      account = cachedCSUser.account;
    }
    if (group === "Group_Default" && cachedCSUser.group !== "Group_Default") {
      group = cachedCSUser.group;
    }
    if (cachedCSUser.userId) {
      userId = cachedCSUser.userId;
    }

    if (name === "CS_Unknown" && cachedConfig?.username) {
      name = cachedConfig.username.toUpperCase();
    }

    return { name, group, account, userId };
  }

  const CONFIG = {
    MANAGEMENT_DOMAINS: ["admin.onpoint.vn", "admin.opollo.vn", "admin.opollo.com", "onpoint.vn", "opollo.vn"],
    ACTIVE_ITEM_SELECTORS: [
      "li.channel-items__el.active",
      ".channel-items li.active",
      ".store-list li.active",
      ".chat-users__room.active",
      ".chat-users__item.active",
      ".chat-item--active",
      ".active-session",
      ".session-item.active",
      ".channel-item.active",
      ".li-chat-item.active",
      ".active .channel-name-wrapper"
    ],
    NAME_SELECTORS: [
      "span.channel-name",
      ".channel-name",
      ".name",
      ".session-name",
      ".title",
      ".brand-name",
      ".item-name",
      "div.text-truncate"
    ],
    CUSTOMER_ID_SELECTORS: [
      "h6.mb-0.mr-1",        // admin.onpoint customer name
      ".customer-id",
      ".id-khach",
      ".customer-name",
      ".recipient-id",
      ".chat-id",
      ".user-id",
      ".order-id"
    ],

    SEND_BUTTON_SELECTORS: [
      "button.button--icon.btn.btn-primary.btn-sm",
      "button[aria-label*='Send' i]",
      "button[title*='Send' i]",
      "button[aria-label*='Gửi' i]",
      "button[title*='Gửi' i]",
      ".send-btn",
      ".btn-send",
      ".composer-send-button",
      "[class*='send'][role='button']"
    ].join(",")
  };


  // Chỉ áp dụng kiểm duyệt Từ cấm / Sai Brand / Sai Sàn trên trang Live Chat (loại trừ hoàn toàn /tickets & trang quản trị khác)
  function isLiveChatModerationAllowed(targetEl = null) {
    const host = window.location.hostname.toLowerCase();
    const path = window.location.pathname.toLowerCase();

    const isManagementHost = CONFIG.MANAGEMENT_DOMAINS.some((d) => host.includes(d));
    if (isManagementHost) {
      if (!path.includes('/live_chat') && !path.includes('/livechat')) {
        return false;
      }
    } else if (path.includes('/ticket')) {
      return false;
    }

    // Ngay cả khi đang ở trang live_chat: nếu người dùng đang gõ trong Modal / Drawer tạo Ticket hoặc form Ticket -> không kiểm duyệt như tin nhắn chat
    if (targetEl && targetEl.nodeType === 1 && targetEl.closest) {
      if (targetEl.closest('.modal, .ant-modal, .ant-drawer, .drawer, [role="dialog"], #ticket-main-section, .ticket-form')) {
        return false;
      }
      const parentForm = targetEl.closest('form');
      if (parentForm && parentForm.querySelector('input[name="concern_id"]')) return false;
    }

    return true;
  }

  function getAnalysis(text) {
    if (!cachedConfig || !text || !isLiveChatModerationAllowed(currentActiveTextarea)) {
      return { forbidden: [], brands: [], platforms: [], typos: [], grammar: [], formatting: [], suggestedText: text || "" };
    }

    const results = { forbidden: [], brands: [], platforms: [], typos: [], grammar: [], formatting: [], suggestedText: "" };
    const context = getCurrentContext();

    // 0) Formatting: dư khoảng cách
    const spaceRegex = / {2,}/g;
    let spaceMatch;
    while ((spaceMatch = spaceRegex.exec(text)) !== null) {
      if (spaceMatch.index === spaceRegex.lastIndex) spaceRegex.lastIndex++;
    }

    // 1) Forbidden (Normalized & Exception-Aware)
    const forbiddenRules = cachedConfig.forbiddenWords || cachedConfig.forbiddenRules?.VI || [];
    if (forbiddenRules.length > 0) {
      const normText = text.normalize('NFC');

      forbiddenRules.forEach(rule => {
        if (!rule) return;
        let forbidden = "";
        let rawExceptions = [];

        if (typeof rule === "string") {
          const parts = rule.split('|').map(s => s.trim().normalize('NFC')).filter(Boolean);
          if (!parts.length) return;
          forbidden = parts[0];
          rawExceptions = parts.slice(1);
        } else if (rule && typeof rule === "object" && rule.word) {
          forbidden = rule.word.trim().normalize('NFC');
          if (rule.exception) {
            rawExceptions = [rule.exception];
          }
        }
        if (!forbidden) return;

        // Tách các từ ngoại lệ (hỗ trợ cả dấu phẩy, chấm phẩy, dấu gạch đứng | hoặc xuống dòng)
        const exceptions = rawExceptions
          .flatMap(exStr => String(exStr).split(/[,;\n|]/))
          .map(s => s.trim().normalize('NFC'))
          .filter(Boolean);

        const forbiddenRegex = new RegExp(`(^|[^\\p{L}])${escapeRegExp(forbidden)}(?=[^\\p{L}]|$)`, 'giu');
        let match;
        while ((match = forbiddenRegex.exec(normText)) !== null) {
          const prefixLen = match[1] ? match[1].length : 0;
          const matchedPos = match.index + prefixLen;
          const matchedEnd = matchedPos + forbidden.length;

          // Kiểm tra xem vị trí từ cấm này có nằm trong cụm ngoại lệ cho phép hay không
          let isException = false;
          for (const ex of exceptions) {
            if (!ex) continue;
            const exEscaped = escapeRegExp(ex).trim().replace(/\s+/g, '\\s+');
            const exRegex = new RegExp(`(^|[^\\p{L}])${exEscaped}(?=[^\\p{L}]|$)`, 'giu');
            let exMatch;
            while ((exMatch = exRegex.exec(normText)) !== null) {
              const exPrefixLen = exMatch[1] ? exMatch[1].length : 0;
              const exPos = exMatch.index + exPrefixLen;
              const exMatchedStr = exMatch[0].slice(exPrefixLen);
              const exEnd = exPos + exMatchedStr.length;

              if (matchedPos >= exPos && matchedEnd <= exEnd) {
                isException = true;
                break;
              }
              if (exMatch.index === exRegex.lastIndex) exRegex.lastIndex++;
            }
            if (isException) break;
          }

          if (!isException) {
            const forbiddenLower = forbidden.toLowerCase();
            if (!results.forbidden.some(item => (item.word || item).toLowerCase() === forbiddenLower)) {
              results.forbidden.push({ word: forbidden, msg: `TỪ CẤM: ${forbidden}` });
            }
          }
          if (match.index === forbiddenRegex.lastIndex) forbiddenRegex.lastIndex++;
        }
      });
    }

    // 2) Brand mismatch
    if (!context.isExternal && context.currentBrand !== "general" && compiledData.brands) {
      compiledData.brands.lastIndex = 0;
      let match;
      const foundBrands = new Set();
      while ((match = compiledData.brands.exec(text)) !== null) {
        const word = match[1];
        if (!areBrandsRelated(word, context.currentBrand, cachedConfig.brandGroups)) {
          const cw = superClean(word);
          if (cw !== context.currentMarketplace && !foundBrands.has(cw)) {
            foundBrands.add(cw);
            results.brands.push({ word, msg: `SAI BRAND (ĐANG CHAT: ${context.currentBrand.toUpperCase()})` });
          }
        }
        if (match.index === compiledData.brands.lastIndex) compiledData.brands.lastIndex++;
      }
    }

    // 3) Platform mismatch (chỉ kiểm tra khi đã xác định được sàn cụ thể — KHÔNG bao giờ báo sai sàn khi đang là "general")
    if (!context.isExternal && context.currentMarketplace && context.currentMarketplace !== "general" && compiledData.marketplaces) {
      compiledData.marketplaces.lastIndex = 0;
      let match;
      const foundPlatforms = new Set();
      while ((match = compiledData.marketplaces.exec(text)) !== null) {
        const rawWord = match[1];
        const word = rawWord.trim().toLowerCase();
        if (word === context.currentMarketplace || context.currentMarketplace.includes(word)) continue;
        if (foundPlatforms.has(word)) continue; // Chống ghi nhận trùng lặp sàn vi phạm trong cùng 1 câu
        foundPlatforms.add(word);

        const currentLabel = context.currentMarketplace.charAt(0).toUpperCase() + context.currentMarketplace.slice(1);
        results.platforms.push({
          word: rawWord,
          msg: `SAI SÀN: ${rawWord.toUpperCase()} (ĐANG CHAT: ${currentLabel.toUpperCase()})`
        });
        if (match.index === compiledData.marketplaces.lastIndex) compiledData.marketplaces.lastIndex++;
      }
    }

    // 4) Pronoun strict
    checkPronounConsistency(text, results);

    // 5) Extension performs no sentence rewriting or grammar alteration (per policy)
    results.suggestedText = text || "";

    return results;
  }

  /**
   * RULE:
   * - Trước dấu phẩy: không có space. Sau dấu phẩy: đúng 1 space. Sau dấu phẩy viết thường.
   * - Sau . ! ? : có 1 space nếu còn chữ tiếp theo (cùng dòng) và viết hoa chữ cái đầu câu.
   * - Đầu câu: viết hoa.
   * - Typo: thay theo typoLookup, giữ case chữ cái đầu nếu từ gốc viết hoa.
   */
  // ---------- PRONOUN STRICT (5 MODES) ----------

  function checkPronounConsistency(text, results) {
    const lower = text.toLowerCase();

    const B = "(^|[^\\p{L}\\p{N}])";
    const E = "(?=$|[^\\p{L}\\p{N}])";

    const rxAC = new RegExp(`${B}(anh\\s*(?:\\/|hoặc|v\\s*à)\\s*chị|chị\\s*(?:\\/|hoặc|v\\s*à)\\s*anh|a\\s*\\/\\s*c|c\\s*\\/\\s*a)${E}`, "giu");
    const rxA = new RegExp(`${B}(anh)${E}`, "giu");
    const rxC = new RegExp(`${B}(chị)${E}`, "giu");
    const rxB = new RegExp(`${B}(bạn)${E}`, "giu");
    const rxM = new RegExp(`${B}(mình)${E}`, "giu");

    const has = (rx, src) => {
      rx.lastIndex = 0;
      return !!rx.exec(src);
    };

    // Mask the neutral AC pronouns to check for specific ones separately
    const masked = lower.replace(rxAC, (full, _b, keyword) => full.replace(keyword, " ".repeat(keyword.length)));

    const found = {
      "Anh/Chị": has(rxAC, lower),
      "Anh": has(rxA, masked),
      "Chị": has(rxC, masked),
      "Bạn": has(rxB, lower),
      "Mình": has(rxM, lower)
    };

    const detectedModes = Object.keys(found).filter((k) => found[k]);

    // Conflict logic:
    // 1. AC Set (Anh/Chị, Anh, Chị) mixed with B Set (Bạn, Mình)
    // 2. Mixing Neutral AC with Specific Anh or Chị
    // 3. Mixing Specific Anh with Specific Chị
    const hasNeutralAC = found["Anh/Chị"];
    const hasSpecificA = found["Anh"];
    const hasSpecificC = found["Chị"];
    const hasACSet = hasNeutralAC || hasSpecificA || hasSpecificC;
    const hasBSet = found["Bạn"] || found["Mình"];

    let conflict = false;
    if (hasACSet && hasBSet) conflict = true;
    if (hasNeutralAC && (hasSpecificA || hasSpecificC)) conflict = true;
    if (hasSpecificA && hasSpecificC) conflict = true;

    if (conflict || detectedModes.length > 2) {
      results.grammar.push({
        word: "conflict_pronoun",
        msg: `Lỗi xưng hô không đồng nhất: ${detectedModes.join(" + ")}`
      });
    }
  }

  let lastViolationAlertHash = "";
  let lastViolationAlertTime = 0;

  function triggerZaloViolationAlert(analysis, actionStatus = "blocked", textContent = "") {
    if (!analysis) return;
    const hasViolation = (analysis.forbidden?.length || 0) > 0 ||
                         (analysis.brands?.length || 0) > 0 ||
                         (analysis.platforms?.length || 0) > 0;
    if (!hasViolation) return;

    const currentText = (textContent || getChatText(currentActiveTextarea) || "").trim();
    if (!currentText) return;

    const violations = [];
    const seenViolationKeys = new Set();

    const addUniqueViolation = (type, word, msg) => {
      const cleanWord = (word || '').replace(/_/g, ' ').trim();
      const key = `${type}__${cleanWord.toLowerCase()}`;
      if (!seenViolationKeys.has(key)) {
        seenViolationKeys.add(key);
        violations.push({ type, word: cleanWord, msg: (msg || '').replace(/_/g, ' ').trim() });
      }
    };

    (analysis.forbidden || []).forEach(f => {
      addUniqueViolation("FORBIDDEN", f.word || f, f.msg || `TỪ CẤM: ${f.word || f}`);
    });
    (analysis.brands || []).forEach(b => {
      addUniqueViolation("BRAND", b.word || b, b.msg || `SAI BRAND: ${b.word || b}`);
    });
    (analysis.platforms || []).forEach(p => {
      addUniqueViolation("PLATFORM", p.word || p, p.msg || `SAI SÀN: ${p.word || p}`);
    });

    if (violations.length === 0) return;

    try {
      // Extract context & CS user info FIRST (fixes ReferenceError TDZ on context!)
      const context = getCurrentContext();
      const csUser = getCurrentCSUser();

      // Additional customerId fallback from active chat card or DOM header
      let customerId = context.customerId;
      if (!customerId || customerId === "N/A" || customerId === "") {
        const activeCardName = document.querySelector(".chat-users__room.active h6, .chat-users__item.active h6, .chat_header h6, .chat_navbar h6, .chat-users__name");
        if (activeCardName && activeCardName.textContent.trim()) {
          customerId = activeCardName.textContent.trim().replace(/\s+/g, ' ');
        }
      }

      // Mask ID khách hàng: chỉ lấy tối đa 6 ký tự đầu, phần còn lại che bằng *****
      const cleanCustId = (customerId || "").replace(/_/g, " ").trim();
      const maskedCustomerId = cleanCustId && cleanCustId !== "N/A" && cleanCustId !== "Chưa xác định"
        ? (cleanCustId.length > 6 ? `${cleanCustId.slice(0, 6)}*****` : `${cleanCustId}*****`)
        : "Chưa xác định";

      const alertKey = `${maskedCustomerId}__${violations.map(v => v.word).sort().join('_')}__${actionStatus}`;
      const now = Date.now();
      if (lastViolationAlertHash === alertKey && (now - lastViolationAlertTime) < 10000) {
        console.log("[Assistant Alert] Anti-spam: Duplicate violation alert suppressed within 10s window.");
        return;
      }
      lastViolationAlertHash = alertKey;
      lastViolationAlertTime = now;

      const payload = {
        csUser: {
          name: csUser.name,
          group: csUser.group,
          account: csUser.account || cachedCSUser.account || cachedConfig?.username || "CS",
          userId: csUser.userId || cachedCSUser.userId || null
        },
        customerId: maskedCustomerId,
        channel: context.channelFullName || document.querySelector(".channel-items__el.active .channel-name")?.textContent?.trim() || "Chưa xác định",
        brand: context.currentBrand !== "general" ? context.currentBrand : "Chưa xác định",
        platform: context.currentMarketplace !== "general" ? context.currentMarketplace : "Chưa xác định",
        violations,
        messageContent: currentText.slice(0, 500),
        actionStatus,
        timestamp: new Date().toISOString(),
        url: window.location.href
      };

      console.log("[Assistant Alert] 🚨 Kích hoạt cảnh báo vi phạm tới Zalo:", payload);

      chrome.runtime.sendMessage({
        action: "ALERT_VIOLATION_ZALO",
        data: payload
      }, (response) => {
        if (chrome.runtime.lastError) {
          console.warn("[Assistant Alert] Lỗi khi gửi message tới background:", chrome.runtime.lastError);
        } else {
          console.log("[Assistant Alert] ✅ Kết quả gửi cảnh báo Zalo:", response);
        }
      });
    } catch (err) {
      console.error("[Assistant Alert] Lỗi không mong muốn khi gửi cảnh báo:", err);
    }
  }

  // ---------- BLOCKING RULES ----------

  function hasBlockingErrors(analysis) {
    // ✅ ONLY these 3 block sending
    return (analysis.forbidden?.length || 0) > 0 || (analysis.brands?.length || 0) > 0 || (analysis.platforms?.length || 0) > 0;
  }

  function enforceBlockIfNeeded(reasonEvent) {
    if (forceAllowSend) {
      console.log("[Assistant] Bypass activated: Allowing action.");
      forceAllowSend = false; // Reset immediately
      return false;
    }

    const t = reasonEvent?.target;
    const btn = t?.closest?.(".btn-primary, button[type='submit'], .btn-save");
    const isTicketAlert = btn && (() => {
      const concernInput = document.querySelector('input[name="concern_id"]');
      if (!concernInput) return false;
      const ticketContainer = concernInput.closest('form, .ant-drawer, .drawer, .ant-modal, .modal, .card, .tab-pane, #ticket-main-section, .ticket-form');
      if (ticketContainer && ticketContainer.contains(btn)) return true;
      if (btn.closest('form')?.querySelector('input[name="concern_id"]')) return true;
      return false;
    })();

    // Nếu đang ở ticket form → chỉ kiểm tra validation ticket, KHÔNG kiểm tra từ cấm/brand trên textarea chat
    if (isTicketAlert) {
      const ticketErrors = getTicketValidationErrors();
      const shouldBlock = ticketErrors.length > 0 && cachedConfig?.blockComplaintTicket;
      if (shouldBlock) {
        if (reasonEvent) {
          reasonEvent.preventDefault?.();
          reasonEvent.stopPropagation?.();
          reasonEvent.stopImmediatePropagation?.();
        }
        showTicketBlockingAlert(ticketErrors, btn);
        return true;
      }
      // Ticket form: cho phép lưu, không check từ cấm/brand/sàn trên chat textarea
      return false;
    }

    // Luôn đồng bộ lại ô nhập tin nhắn đang active (tránh đọc nhầm textarea cũ đã bị Vue/React unmount khi đổi khung chat!)
    const evTarget = reasonEvent?.target;
    if (evTarget && evTarget.nodeType === 1) {
      if (evTarget.tagName === "TEXTAREA") {
        currentActiveTextarea = evTarget;
      } else if (evTarget.isContentEditable) {
        currentActiveTextarea = evTarget.closest?.('[contenteditable="true"]') || evTarget;
      }
    }
    if (!currentActiveTextarea || !document.contains(currentActiveTextarea)) {
      findActiveTextarea();
    }

    // Loại trừ hoàn toàn trang /tickets và các trang không phải Live Chat
    if (!isLiveChatModerationAllowed(evTarget || currentActiveTextarea)) {
      return false;
    }

    const latestVal = getChatText(currentActiveTextarea).trim();
    if (!latestVal) return false;

    if (!cachedConfig) return false;

    const analysis = getAnalysis(latestVal);
    const isBlocking = hasBlockingErrors(analysis);

    // Debug log for specifically for test pages
    console.log("[Assistant] enforceBlockIfNeeded (Chat):", { isBlocking, event: reasonEvent?.type });

    if (isBlocking) {
      console.log("[Assistant] 🛑 BLOCKING detected. Halting event.");

      // Crucial: Stop immediately FIRST so sending is ALWAYS halted even if alert throws
      if (reasonEvent) {
        reasonEvent.preventDefault?.();
        reasonEvent.stopPropagation?.();
        reasonEvent.stopImmediatePropagation?.();
      }

      // Gửi cảnh báo ngay lập tức về Group Zalo & Quality Dashboard
      const actionStatus = reasonEvent?.type === "keydown" ? "enter_pressed" : "blocked";
      triggerZaloViolationAlert(analysis, actionStatus, latestVal);

      // Disable send button to prevent page from sending on re-click
      const sendBtn = document.querySelector(CONFIG.SEND_BUTTON_SELECTORS);
      if (sendBtn) {
        sendBtn.style.pointerEvents = 'none';
        sendBtn.style.opacity = '0.5';
      }

      showBlockingAlert(analysis, sendBtn);
      return true;
    }
    return false;
  }

  function getTicketValidationErrors() {
    const errors = [];

    // 1. Check Concern Issue (Starts with "Khiếu nại")
    // Find the concern_id input first, then look for the text in the same container
    const concernInput = document.querySelector('input[name="concern_id"]');
    let concernText = "";

    if (concernInput) {
      // Look for the React-Select value display in the same group/form-group
      const container = concernInput.closest('.form-group, .position-relative, .css-2b097c-container');
      if (container) {
        // Find any element with a class ending in -singleValue (React-Select standard)
        const displayEl = container.querySelector('[class$="-singleValue"], [class*="-singleValue"]');
        concernText = (displayEl?.textContent || "").trim();
      }
    }

    // Fallback search if above logic fails
    if (!concernText) {
      const fallbackEl = document.querySelector('[class*="-singleValue"]');
      concernText = (fallbackEl?.textContent || "").trim();
    }

    // Detect "Khiếu nại" (case insensitive, handle accents)
    const isComplaint = concernText.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").startsWith("khieu nai");

    if (!isComplaint) {
      return []; // Not a complaint, skip extra validation
    }

    // 2. Check Mandatory Fields
    const fieldMap = {
      "order_id": "Order Number",
      "order_item_sku": "Order item SKU",
      "order_item_name": "Order product name"
    };

    Object.keys(fieldMap).forEach(name => {
      const input = document.querySelector(`input[name="${name}"]`);
      if (!input || !input.value.trim()) {
        errors.push(fieldMap[name]);
      }
    });

    // 3. Check Root Cause
    // Bỏ qua bắt buộc điền Root Cause đối với CI đặc thù
    const isExceptionRootCause = concernText.includes("Tình trạng xử lý khiếu nại");
    if (!isExceptionRootCause) {
      const rootCauseInput = document.querySelector('input[name="root_cause_id"]');
      if (!rootCauseInput || !rootCauseInput.value.trim() || rootCauseInput.value === "0") {
        errors.push("Root Cause");
      }
    }

    // 4. Check Description (Quill Editor)
    const quillEditor = document.querySelector('.ql-editor');
    const descText = (quillEditor?.textContent || "").trim();
    if (!descText || descText === "") {
      errors.push("Description");
    }

    return errors;
  }

  function showTicketBlockingAlert(errors, targetButton) {
    if (!suggestionPanel) createUIElements();

    const mascotUrl = (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getURL)
      ? chrome.runtime.getURL("mascot_alert.png")
      : "mascot_alert.png";
    const errorListHtml = errors.map(e => `<li>• ${e}</li>`).join("");

    suggestionPanel.innerHTML = `
      <div class="assistant-block-alert">
        <div class="assistant-alert-mascot">
          <img src="${mascotUrl}" alt="Mascot" />
        </div>
        <div class="assistant-alert-content">
          <h3 class="assistant-alert-title">SOP Nhắc Nhở! 🎀</h3>
          <p class="assistant-alert-msg" style="text-align: left; margin-bottom: 15px;">
            Hành trình Khiếu nại cần điền đầy đủ thông tin nè. Bạn đang thiếu:
          </p>
          <ul style="text-align: left; list-style: none; padding: 0; margin-bottom: 20px; font-size: 14px; color: #ef4444; font-weight: 600;">
            ${errorListHtml}
          </ul>
          <div class="assistant-alert-actions">
             <button class="assistant-alert-btn-main" id="assistant-ticket-fix">Kiểm tra ngay</button>
             <button class="assistant-alert-btn-sub" id="assistant-ticket-bypass">Vẫn lưu</button>
          </div>
        </div>
      </div>
    `;

    suggestionPanel.style.display = "block";
    if (assistantOverlay) assistantOverlay.style.display = "block";
    suggestionPanel.classList.add("assistant-blocking-active");
    suggestionPanel.style.position = "fixed";
    suggestionPanel.style.left = "50%";
    suggestionPanel.style.top = "50%";
    suggestionPanel.style.transform = "translate(-50%, -50%)";
    suggestionPanel.style.zIndex = "9999999";

    document.getElementById("assistant-ticket-fix")?.addEventListener("click", () => {
      suggestionPanel.style.display = "none";
      suggestionPanel.classList.remove("assistant-blocking-active");
    });

    document.getElementById("assistant-ticket-bypass")?.addEventListener("click", () => {
      suggestionPanel.style.display = "none";
      suggestionPanel.classList.remove("assistant-blocking-active");
      forceAllowSend = true;
      targetButton?.click(); // Re-trigger the button click
    });
  }

  function showBlockingAlert(analysis, sendBtn = null) {
    if (!suggestionPanel) createUIElements();

    let issue = "vi phạm";
    if (analysis.forbidden?.length) issue = "sai Từ cấm";
    else if (analysis.brands?.length) issue = "sai Brand";
    else if (analysis.platforms?.length) issue = "sai Sàn";

    const mascotUrl = chrome.runtime.getURL("mascot_alert.png");

    suggestionPanel.innerHTML = `
    <div class="assistant-block-alert">
      <div class="assistant-alert-mascot">
        <img src="${mascotUrl}" alt="Mascot" />
      </div>
      <div class="assistant-alert-content">
        <h3 class="assistant-alert-title">Hông bé ơi! 🛑</h3>
        <p class="assistant-alert-msg">Đang <strong>${issue}</strong> kìa! Kiểm tra lại nha không là bị ký warning đó. 😂</p>
        <div class="assistant-alert-actions">
           <button class="assistant-alert-btn-main" id="assistant-alert-fix">Kiểm tra ngay</button>
           <div class="assistant-alert-btn-sub-row">
             <button class="assistant-alert-btn-sub" id="assistant-alert-bypass">Vẫn gửi</button>
             <button class="assistant-alert-btn-sub" id="assistant-alert-close">Đóng</button>
           </div>
        </div>
      </div>
    </div>
  `;

    suggestionPanel.style.display = "block";
    if (assistantOverlay) assistantOverlay.style.display = "block";
    suggestionPanel.classList.add("assistant-blocking-active");

    // Center only for blocking alert
    suggestionPanel.style.position = "fixed";
    suggestionPanel.style.left = "50%";
    suggestionPanel.style.top = "50%";
    suggestionPanel.style.transform = "translate(-50%, -50%)";
    suggestionPanel.style.width = "auto";
    suggestionPanel.style.height = "auto";
    suggestionPanel.style.zIndex = "9999999";

    document.getElementById("assistant-alert-fix")?.addEventListener("click", () => {
      suggestionPanel.classList.remove("assistant-blocking-active");
      showSuggestionPanel(analysis);
    });
    document.getElementById("assistant-alert-bypass")?.addEventListener("click", () => {
      const currentChatText = getChatText(currentActiveTextarea).trim();
      
      // LOG: Bypass action
      reportQualityAction("bypass_block", {
        issue: issue,
        text: currentChatText
      });

      // Gửi cảnh báo Zalo cập nhật trạng thái đã cố tình bypass gửi
      triggerZaloViolationAlert(analysis, "bypassed", currentChatText);

      suggestionPanel.classList.remove("assistant-blocking-active");
      hideUI(false); // Preserve bypass flag

      // Re-enable bypass and auto-reset after safety timeout
      forceAllowSend = true;
      setTimeout(() => { forceAllowSend = false; }, 2500);

      // Re-enable send button completely (styles, disabled state, classes)
      const foundSendBtn = sendBtn || document.querySelector(CONFIG.SEND_BUTTON_SELECTORS);
      if (foundSendBtn) {
        foundSendBtn.style.pointerEvents = '';
        foundSendBtn.style.opacity = '';
        foundSendBtn.disabled = false;
        foundSendBtn.removeAttribute('disabled');
        foundSendBtn.removeAttribute('aria-disabled');
        foundSendBtn.classList.remove('disabled', 'ant-btn-disabled');

        console.log("[Assistant] User bypassed: Triggering send button click.");
        foundSendBtn.click();
      } else {
        console.warn("[Assistant] Bypassed but send button not found for auto-click.");
      }
    });

    document.getElementById("assistant-alert-close")?.addEventListener("click", () => {
      suggestionPanel.classList.remove("assistant-blocking-active");

      // Re-enable send button when closing alert
      const foundSendBtn = sendBtn || document.querySelector(CONFIG.SEND_BUTTON_SELECTORS);
      if (foundSendBtn) {
        foundSendBtn.style.pointerEvents = '';
        foundSendBtn.style.opacity = '';
        foundSendBtn.disabled = false;
        foundSendBtn.removeAttribute('disabled');
        foundSendBtn.removeAttribute('aria-disabled');
        foundSendBtn.classList.remove('disabled', 'ant-btn-disabled');
      }

      hideUI();
    });
  }

  // ---------- UI ----------

  function showSuggestionPanel(analysis, isHoverMode = false) {
    const latestVal = getChatText(currentActiveTextarea);
    updateToolbarStatus(analysis, latestVal);
    if (!suggestionPanel) createUIElements();
    if (!suggestionPanel) return; // Critical failure safety

    // Force visibility and top-most layer
    suggestionPanel.style.display = "block";
    suggestionPanel.style.position = "fixed";
    suggestionPanel.style.zIndex = "2147483647";
    suggestionPanel.style.visibility = "visible";
    suggestionPanel.style.opacity = "1";

    if (isMinimized) {
      suggestionPanel.classList.add("assistant-is-minimized");
    } else {
      suggestionPanel.classList.remove("assistant-is-minimized");
    }

    suggestionPanel.style.opacity = userSavedOpacity;

    if (userSavedPosition) {
      suggestionPanel.style.top = userSavedPosition.top;
      suggestionPanel.style.left = userSavedPosition.left;
      suggestionPanel.style.transform = "none";
    } else {
      suggestionPanel.style.left = "";
      suggestionPanel.style.top = "";
      suggestionPanel.style.transform = "";
    }

    if (isHoverMode) {
      suggestionPanel.style.width = "";
      suggestionPanel.style.height = "";
    } else if (userSavedSize && !isMinimized) {
      suggestionPanel.style.width = userSavedSize.width;
      suggestionPanel.style.height = userSavedSize.height;
    }

    const valNow = getChatText(currentActiveTextarea);
    const suggestedText = analysis.suggestedText || valNow || "";
    const ctxNow = getCurrentContext();

    const formatLabelCap = (s) => {
      if (!s) return "";
      const str = String(s).trim();
      return str.charAt(0).toUpperCase() + str.slice(1);
    };

    // Structured items for clean Apple-style hover tooltip
    const structuredAlerts = [];
    const seenAlertKeys = new Set();
    const pushAlert = (type, label, word, contextHint, isCrit) => {
      const key = `${type}|${(word || "").toLowerCase()}|${contextHint}`;
      if (seenAlertKeys.has(key)) return;
      seenAlertKeys.add(key);
      structuredAlerts.push({ type, label, word: word || "", contextHint: contextHint || "", isCrit });
    };

    (analysis.forbidden || []).forEach(v => {
      const w = typeof v === "string" ? v : (v.word || v.msg || "");
      pushAlert("forbidden", "Từ cấm", w, "Không được phép gửi", true);
    });
    (analysis.brands || []).forEach(v => {
      const w = typeof v === "string" ? v : (v.word || "");
      const brandLabel = ctxNow.currentBrand && ctxNow.currentBrand !== "general" ? ctxNow.currentBrand : "";
      pushAlert("brand", "Sai Brand", w, brandLabel ? `Đang chat: ${brandLabel}` : "Không khớp gian hàng", true);
    });
    (analysis.platforms || []).forEach(v => {
      const w = typeof v === "string" ? v : (v.word || "");
      const marketLabel = ctxNow.currentMarketplace && ctxNow.currentMarketplace !== "general"
        ? formatLabelCap(ctxNow.currentMarketplace)
        : "";
      pushAlert("platform", "Sai sàn", w, marketLabel ? `Đang chat: ${marketLabel}` : "Không khớp sàn hiện tại", true);
    });
    (analysis.grammar || []).filter(g => g && g.msg && !g.msg.startsWith("Đã sửa") && !g.msg.startsWith("Đã thêm")).forEach(g => {
      pushAlert("grammar", "Gợi ý", "", g.msg, false);
    });
    (analysis.typos || []).forEach(v => {
      pushAlert("typo", "Chính tả", "", v.msg || v.word || v, false);
    });

    const hoverAlertsHtml = structuredAlerts.length
      ? `<div class="assistant-tooltip-list">
          ${structuredAlerts.map((item) => `
            <div class="assistant-alert-row ${item.isCrit ? 'is-crit' : 'is-warn'}">
              <span class="assistant-alert-tag">${escapeHtml(item.label)}</span>
              <div class="assistant-alert-detail">
                ${item.word ? `<span class="assistant-alert-word">${escapeHtml(item.word)}</span>` : ''}
                ${item.contextHint ? `<span class="assistant-alert-ctx">${escapeHtml(item.contextHint)}</span>` : ''}
              </div>
              ${item.isCrit && item.word ? `<button type="button" class="assistant-alert-remove-btn" data-remove-word="${escapeHtml(item.word)}" title="Xóa từ này khỏi tin nhắn">Xóa</button>` : ''}
            </div>
          `).join("")}
        </div>`
      : `<div class="assistant-tooltip-ok">
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>
          <span>Nội dung hợp lệ, sẵn sàng gửi</span>
        </div>`;

    const critKeywords = ["Từ cấm", "Sai Brand", "Sai Sàn"];
    const lines = [];

    // grammar (pronoun/mechanics/repetition)
    (analysis.grammar || []).filter(g => g && g.msg).forEach(g => {
      const isCrit = critKeywords.some(k => g.msg.toLowerCase().includes(k.toLowerCase()));
      const isProcessed = g.msg.startsWith("Đã sửa") || g.msg.startsWith("Đã thêm");
      const isWarn = true;
      lines.push({ text: g.msg, crit: isCrit, processed: isProcessed, warn: isWarn && !isProcessed });
    });

    // forbidden/brand/platform each as its own line
    (analysis.forbidden || []).forEach(v => lines.push({ text: v.msg || v.word || v, crit: true }));
    (analysis.brands || []).forEach(v => lines.push({ text: v.msg || v.word || v, crit: true }));
    (analysis.platforms || []).forEach(v => lines.push({ text: v.msg || v.word || v, crit: true }));
    (analysis.typos || []).forEach(v => lines.push({ text: v.msg || v.word || v, warn: true }));
    (analysis.formatting || []).forEach(v => lines.push({ text: v.msg || v.word || v, warn: true }));

    // unique keep order
    const seen = new Set();
    const finalLines = [];
    for (const l of lines) {
      const key = (l.text || "").trim();
      if (!key) continue;
      if (seen.has(key)) continue;
      seen.add(key);
      finalLines.push(l);
    }

    finalLines.sort((a, b) => {
      const getP = (item) => {
        if (item.crit) return 1;
        if (item.processed) return 2;
        return 3;
      };
      return getP(a) - getP(b);
    });

    const errorsHtml = finalLines.length
      ? `<ul class="assistant-list">
        ${finalLines.map(l => {
        let cls = "";
        if (l.crit) cls = "assistant-crit-error";
        else if (l.processed) cls = "assistant-processed-msg";
        else if (l.warn) cls = "assistant-warn-msg";
        return `<li class="${cls}">${escapeHtml(l.text)}</li>`;
      }).join("")}
      </ul>`
      : `<div class="assistant-empty">Không phát hiện lỗi</div>`;

    if (suggestedText.length > 150) {
      suggestionPanel.classList.add("assistant-wide");
    } else {
      suggestionPanel.classList.remove("assistant-wide");
    }

    const actionsHtml = `
    <div class="assistant-actions assistant-actions-alone">
      <button class="assistant-secondary-btn" id="assistant-close-panel" type="button">Đóng</button>
    </div>
  `;

    // Simplified UI for Hover Mode (Compact Apple Tooltip)
    suggestionPanel.className = `assistant-suggestion-panel ${isHoverMode ? 'assistant-mini-mode' : ''}`;

    if (isHoverMode) {
      suggestionPanel.innerHTML = `
        <div class="assistant-panel assistant-tooltip-panel">
          ${hoverAlertsHtml}
        </div>
      `;

      // Bind 1-click quick word removal buttons
      suggestionPanel.querySelectorAll(".assistant-alert-remove-btn").forEach((btn) => {
        btn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          const wordToRemove = btn.getAttribute("data-remove-word");
          if (!wordToRemove || !currentActiveTextarea) return;
          const currentTxt = getChatText(currentActiveTextarea);
          const escaped = wordToRemove.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const rx = new RegExp(`(?<!\\p{L})${escaped}(?!\\p{L})`, "giu");
          const cleaned = currentTxt.replace(rx, "").replace(/[ \t]{2,}/g, " ").trim();
          setChatText(currentActiveTextarea, cleaned);
          currentActiveTextarea.focus();
        });
      });
    } else {
      suggestionPanel.innerHTML = `
      <div class="assistant-panel ${isMinimized ? 'assistant-minimized-state' : ''} ${isHoverMode ? 'assistant-mini-mode-inner' : ''}" style="max-height: 85vh !important; display: flex !important; flex-direction: column !important; overflow: hidden !important; min-width: 320px;">
        <div class="assistant-panel-header" id="assistant-drag-handle" style="cursor: move;">
          <div class="assistant-title" style="font-size: 11px;">✨ Kiểm tra nội dung</div>
          <div class="header-tools" style="display: flex; align-items: center; gap: 4px;">
            ${!isHoverMode ? `
            <div class="assistant-opacity-wrapper" style="display: none; align-items: center; gap: 6px; background: rgba(255,255,255,0.9); padding: 2px 8px; border-radius: 10px; border: 1px solid #ddd; margin-right: 2px; box-shadow: 0 2px 4px rgba(0,0,0,0.05);">
               <span style="font-size: 9px; font-weight: 800; color: #6366f1;">${Math.round(userSavedOpacity * 100)}%</span>
               <input type="range" id="assistant-opacity-slider" min="0.2" max="1" step="0.05" value="${userSavedOpacity}" style="width: 50px; height: 3px; cursor: pointer;">
            </div>
            <button class="assistant-min-btn" id="assistant-opacity-toggle" title="Độ trong suốt" type="button" style="padding: 4px;">🌓</button>
            <button class="assistant-min-btn" id="assistant-minimize-toggle" title="${isMinimized ? 'Mở rộng' : 'Thu nhỏ'}" type="button" style="padding: 4px;">
              ${isMinimized ? '🔳' : '➖'}
            </button>
            ` : ''}
            <button class="assistant-x" id="assistant-x-btn" type="button" aria-label="Close" style="padding: 4px 6px;">✕</button>
          </div>
        </div>

        <div class="assistant-panel-body" style="flex: 1; overflow-y: auto; padding: 12px; ${isMinimized ? 'display: none;' : ''}">
          ${errorsHtml}
        </div>

        <div class="assistant-panel-footer" style="${isMinimized ? 'display: none;' : ''}">
          ${actionsHtml}
        </div>

        <div class="assistant-resize-handle" style="${isMinimized ? 'display: none;' : ''}"></div>
      </div>
    `;
    }

    // Hover state management for the panel itself
    suggestionPanel.onmouseenter = () => {
      isPanelHovered = true;
      if (suggestionHideTimer) clearTimeout(suggestionHideTimer);
    };
    suggestionPanel.onmouseleave = () => {
      isPanelHovered = false;
      if (isHoverMode) {
        suggestionHideTimer = setTimeout(() => hideUI(), 400);
      }
    };

    suggestionPanel.style.display = "block";
    if (!isHoverMode) {
      makeDraggable(suggestionPanel, "#assistant-drag-handle");
    }

    // Persist size changes
    if (!isMinimized) {
      const ro = new ResizeObserver(entries => {
        for (let entry of entries) {
          const { width, height } = entry.contentRect;
          if (width > 0 && height > 0) {
            userSavedSize = { width: suggestionPanel.style.width, height: suggestionPanel.style.height };
            chrome.storage.sync.set({ assistantPanelSize: userSavedSize });
          }
        }
      });
      ro.observe(suggestionPanel);
    }

    const toggleMinimize = () => {
      isMinimized = !isMinimized;
      chrome.storage.sync.set({ assistantPanelMinimized: isMinimized });
      showSuggestionPanel(analysis); // Re-render
    };

    document.getElementById("assistant-minimize-toggle")?.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleMinimize();
    });

    // Opacity control
    const opWrapper = suggestionPanel.querySelector(".assistant-opacity-wrapper");
    document.getElementById("assistant-opacity-toggle")?.addEventListener("click", (e) => {
      e.stopPropagation();
      opWrapper.style.display = opWrapper.style.display === "none" ? "flex" : "none";
    });

    const opSlider = document.getElementById("assistant-opacity-slider");
    opSlider?.addEventListener("input", (e) => {
      const val = parseFloat(e.target.value);
      suggestionPanel.style.opacity = val;
      userSavedOpacity = val;
      opWrapper.querySelector("span").textContent = `${Math.round(val * 100)}%`;
      chrome.storage.sync.set({ assistantPanelOpacity: val });
    });

    const close = () => hideUI();
    document.getElementById("assistant-x-btn")?.addEventListener("click", close);

    // Reposition panel
    if (isHoverMode) {
      positionNearToolbar();
    } else {
      repositionPanel();
    }

    document.getElementById("assistant-close-panel")?.addEventListener("click", (e) => {
      e.stopPropagation();
      hideUI();
    });
  }

  function positionNearToolbar() {
    const pill = document.getElementById("assistant-toolbar-status");
    if (!pill || !suggestionPanel) return;

    // Ensure panel is in mini mode for sizing
    suggestionPanel.style.width = "auto";
    suggestionPanel.classList.add("assistant-mini-mode");

    const rect = pill.getBoundingClientRect();
    const panelHeight = suggestionPanel.offsetHeight || 100;

    // Target center of the pill
    let left = rect.left + (rect.width / 2);
    let top = rect.top - panelHeight - 12;

    // If no room above, show below
    if (top < window.scrollY + 10) {
      top = rect.bottom + 12;
    }

    suggestionPanel.style.position = "fixed";
    suggestionPanel.style.left = `${left}px`;
    suggestionPanel.style.top = `${top}px`;
    suggestionPanel.style.transform = "translateX(-50%)";
  }

  function repositionPanel() {
    if (!suggestionPanel || !currentActiveTextarea || suggestionPanel.style.display === "none") return;
    if (isMinimized) return; // Don't snap bubble back
    if (userSavedPosition) return; // Respect manual drag

    const rect = currentActiveTextarea.getBoundingClientRect();
    const panelHeight = suggestionPanel.offsetHeight || 160;
    const panelWidth = suggestionPanel.offsetWidth || 400;
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;

    // Predict positioning
    let topPos = rect.top - panelHeight - 40;

    // If not enough space above, move below
    if (topPos < 10) {
      topPos = rect.bottom + 10;
      if (topPos + panelHeight > viewportHeight - 10) {
        topPos = 10; // Fallback to safe top
      }
    }

    // Failsafe: if topPos is still wacky or textarea is hidden
    if (rect.width === 0 || rect.height === 0 || isNaN(topPos)) {
      topPos = 20;
    }

    suggestionPanel.style.top = `${topPos}px`;

    // Horizontal positioning
    let leftPos = rect.left;
    if (leftPos + panelWidth > viewportWidth - 20) {
      leftPos = viewportWidth - panelWidth - 20;
    }
    if (leftPos < 10 || isNaN(leftPos)) leftPos = 10;

    suggestionPanel.style.left = `${leftPos}px`;
  }

  function handleInput(e) {
    if (!isLiveChatModerationAllowed(e?.target)) {
      hideUI();
      updateToolbarStatus(null, "");
      return;
    }

    currentActiveTextarea = e.target;

    const nowVal = getChatText(currentActiveTextarea).trim();
    if (!nowVal) {
      hideUI();
      updateToolbarStatus(null, ""); // Explicitly clear toolbar when truly empty
      return;
    }

    clearTimeout(typingTimer);
    const textareaRef = currentActiveTextarea;

    typingTimer = setTimeout(() => {
      if (!textareaRef || textareaRef !== currentActiveTextarea) return;

      // Ensure config is loaded or try to reload
      if (!cachedConfig) {
        chrome.storage.local.get("remoteConfig", (data) => {
          if (data.remoteConfig) updateCachedConfig(data.remoteConfig);
        });
      }

      const latestVal = getChatText(textareaRef).trim();
      if (!latestVal) {
        hideUI();
        updateToolbarStatus(null, "");
        return;
      }

      const analysis = getAnalysis(latestVal);
      updateToolbarStatus(analysis, latestVal);

      const isDifferent = analysis.suggestedText !== latestVal;
      const isCritical =
        (analysis.forbidden?.length || 0) > 0 ||
        (analysis.brands?.length || 0) > 0 ||
        (analysis.platforms?.length || 0) > 0;

      const hasError = isCritical ||
        (analysis.typos?.length || 0) > 0 ||
        (analysis.grammar?.length || 0) > 0 ||
        (analysis.formatting?.length || 0) > 0 ||
        isDifferent;

      currentAnalysis = hasError ? analysis : null;

      // COMPLETELY REMOVED AUTOMATIC POPUPS
      // We only update the toolbar status (done above) and keep currentAnalysis 
      // ready for the hover listener in updateToolbarStatus/injectMacroToolbarButton.
      if (!isPanelHovered) hideUI();
    }, doneTypingInterval);
  }

  function hideUI(resetBypass = true) {
    clearTimeout(typingTimer);
    if (suggestionPanel) {
      suggestionPanel.style.display = "none";
      suggestionPanel.classList.remove("assistant-blocking-active");
    }
    if (assistantOverlay) {
      assistantOverlay.style.display = "none";
    }
    if (resetBypass) {
      forceAllowSend = false;
    }

    // REMOVED: statusPill.style.display = "none" from here
    // Toolbar should be managed solely by updateToolbarStatus(analysis, text)
    // to allow 'Perfect' label to persist even when suggestion panel is hidden.
  }

  // ---------- SEND BLOCK HOOKS ----------
  let lastEnterBlockTimestamp = 0;

  function resolveEditableTarget(el) {
    if (!el || el.nodeType !== 1) return null;
    if (el.tagName === "TEXTAREA") return el;
    if (el.isContentEditable) return el.closest?.('[contenteditable="true"]') || el;
    return null;
  }

  function onTextareaKeyDown(ev) {
    if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) {
      const editable = resolveEditableTarget(ev.target);
      if (editable) currentActiveTextarea = editable;

      const blocked = enforceBlockIfNeeded(ev);
      if (blocked) {
        lastEnterBlockTimestamp = Date.now();
        return;
      }

      // If not blocked, check if message sent (cleared) after a short delay
      setTimeout(() => {
        const val = getChatText(editable || ev.target).trim();
        if (!val) hideUI();
      }, 300);
    }

    if (ev.key === "Escape") hideUI();
  }

  // 2) Block form submit
  function onFormSubmit(ev) {
    if (!currentActiveTextarea) return;
    const form = ev.target;
    if (form && form.contains(currentActiveTextarea)) {
      const blocked = enforceBlockIfNeeded(ev);
      if (blocked) return;
    }
  }

  // Helper: find send button from event target
  function findSendButtonFromEvent(t) {
    if (!t) return null;
    let btn = t.closest?.("button.button--icon.btn.btn-primary.btn-sm");
    if (!btn) {
      const candidate = t.closest?.("button.button--icon");
      if (candidate) {
        const label = (candidate.textContent || "").trim().toLowerCase();
        if (label === "send" || label.includes("send")) btn = candidate;
      }
    }
    if (!btn) btn = t.closest?.(CONFIG.SEND_BUTTON_SELECTORS);
    if (!btn) {
      const isTicketForm = document.querySelector('input[name="concern_id"]');
      if (isTicketForm) {
        btn = t.closest?.(".btn-primary, .btn-save, button[type='submit']");
      }
    }
    return btn;
  }

  // 3a) Block at pointerdown (EARLIEST event - fires before mousedown, before page scripts)
  function onGlobalPointerDownCapture(ev) {
    if (ev.button !== 0) return;
    const btn = findSendButtonFromEvent(ev.target);
    if (!btn) return;

    // Check if it is a ticket button
    const isTicketButton = btn && (() => {
      const concernInput = document.querySelector('input[name="concern_id"]');
      if (!concernInput) return false;
      const ticketContainer = concernInput.closest('form, .ant-drawer, .drawer, .ant-modal, .modal, .card, .tab-pane, #ticket-main-section, .ticket-form');
      if (ticketContainer && ticketContainer.contains(btn)) return true;
      if (btn.closest('form')?.querySelector('input[name="concern_id"]')) return true;
      return false;
    })();

    if (isTicketButton) {
      const ticketErrors = getTicketValidationErrors();
      const shouldBlock = ticketErrors.length > 0 && cachedConfig?.blockComplaintTicket;
      if (shouldBlock) {
        btn.disabled = true;
        btn.style.pointerEvents = 'none';
        btn.style.opacity = '0.5';
        ev.preventDefault?.();
        ev.stopPropagation?.();
        ev.stopImmediatePropagation?.();
        showTicketBlockingAlert(ticketErrors, btn);
      }
      return; // Do NOT run chat input validation for ticket buttons
    }

    // Loại trừ hoàn toàn trang /tickets và các trang không phải Live Chat
    if (!isLiveChatModerationAllowed(currentActiveTextarea)) return;

    // Đảm bảo currentActiveTextarea luôn được set
    if (!currentActiveTextarea || !document.contains(currentActiveTextarea)) {
      findActiveTextarea();
    }

    // Nếu vẫn không tìm thấy textarea thì bỏ qua
    if (!currentActiveTextarea || !isLiveChatModerationAllowed(currentActiveTextarea)) return;

    const latestVal = getChatText(currentActiveTextarea).trim();
    if (!latestVal) return;
    if (!cachedConfig) return;

    const analysis = getAnalysis(latestVal);
    const isBlocking = hasBlockingErrors(analysis);

    if (isBlocking) {
      // Vô hiệu hóa button ngay lập tức bằng disabled attribute
      btn.disabled = true;
      btn.style.pointerEvents = 'none';
      btn.style.opacity = '0.5';
      ev.preventDefault?.();
      ev.stopPropagation?.();
      ev.stopImmediatePropagation?.();
      showBlockingAlert(analysis, btn);
    }
  }

  // 3b) Block at mousedown (backup for pointerdown)
  function onGlobalMouseDownCapture(ev) {
    if (ev.button !== 0) return;
    const btn = findSendButtonFromEvent(ev.target);
    if (!btn) return;
    // Nếu button đã bị disabled bởi pointerdown thì bỏ qua
    if (btn.disabled) {
      ev.preventDefault?.();
      ev.stopPropagation?.();
      ev.stopImmediatePropagation?.();
      return;
    }
    const blocked = enforceBlockIfNeeded(ev);
    if (blocked) {
      btn.disabled = true;
      btn.style.pointerEvents = 'none';
      btn.style.opacity = '0.5';
    }
  }

  // 3c) Block send button click (backup)
  function onGlobalClickCapture(ev) {
    if (ev.defaultPrevented) return;
    const btn = findSendButtonFromEvent(ev.target);
    if (!btn) return;
    if (btn.disabled) {
      ev.preventDefault?.();
      ev.stopPropagation?.();
      ev.stopImmediatePropagation?.();
      return;
    }

    const blocked = enforceBlockIfNeeded(ev);
    if (blocked) {
      btn.disabled = true;
      btn.style.pointerEvents = 'none';
      btn.style.opacity = '0.5';
      return;
    }

    // Not blocked: check if message sent after delay
    setTimeout(() => {
      const activeEl = currentActiveTextarea || document.activeElement;
      const val = getChatText(activeEl).trim();
      if (!val) hideUI();
    }, 300);
  }
  // Global capture to block send click & submit
  document.addEventListener("pointerdown", onGlobalPointerDownCapture, true);
  document.addEventListener("mousedown", onGlobalMouseDownCapture, true);
  document.addEventListener("click", onGlobalClickCapture, true);
  document.addEventListener("submit", onFormSubmit, true);

  function initSendButtonBlocking() {
    document.addEventListener('pointerdown', function(ev) {
      if (ev.button !== 0) return;
      var btn = ev.target.closest('button');
      if (!btn) return;
      if (btn.matches('button.button--icon.btn.btn-primary.btn-sm') || btn.matches('.send-btn, .btn-send, [class*="send"][role="button"]')) {
        var panel = document.getElementById('assistant-suggestion-panel');
        if (panel && panel.classList.contains('assistant-blocking-active')) {
          btn.disabled = true;
          btn.style.pointerEvents = 'none';
          btn.style.opacity = '0.5';
          ev.preventDefault();
          ev.stopPropagation();
          ev.stopImmediatePropagation();
        }
      }
    }, true);

    window.addEventListener('message', function(ev) {
      if (ev.data && ev.data.type === 'ASSISTANT_DISABLE_SEND') {
        var btn = document.querySelector('button.button--icon.btn.btn-primary.btn-sm, .send-btn, .btn-send, [class*="send"][role="button"]');
        if (btn) {
          btn.disabled = true;
          btn.style.pointerEvents = 'none';
          btn.style.opacity = '0.5';
        }
      }
      if (ev.data && ev.data.type === 'ASSISTANT_ENABLE_SEND') {
        var btn = document.querySelector('button.button--icon.btn.btn-primary.btn-sm, .send-btn, .btn-send, [class*="send"][role="button"]');
        if (btn) {
          btn.disabled = false;
          btn.style.pointerEvents = '';
          btn.style.opacity = '';
        }
      }
    });

    setInterval(function() {
      var panel = document.getElementById('assistant-suggestion-panel');
      if (panel && panel.classList.contains('assistant-blocking-active')) {
        var btn = document.querySelector('button.button--icon.btn.btn-primary.btn-sm, .send-btn, .btn-send, [class*="send"][role="button"]');
        if (btn) {
          if (!btn.disabled) {
            btn.disabled = true;
          }
          btn.style.pointerEvents = 'none';
          btn.style.opacity = '0.5';
        }
      }
    }, 50);

    var observer = new MutationObserver(function() {
      var panel = document.getElementById('assistant-suggestion-panel');
      if (panel && panel.classList.contains('assistant-blocking-active')) {
        var btn = document.querySelector('button.button--icon.btn.btn-primary.btn-sm, .send-btn, .btn-send, [class*="send"][role="button"]');
        if (btn && !btn.disabled) {
          btn.disabled = true;
          btn.style.pointerEvents = 'none';
          btn.style.opacity = '0.5';
        }
      }
    });
    var targetNode = document.body || document.documentElement;
    if (targetNode) {
      observer.observe(targetNode, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled'] });
    }
  }
  initSendButtonBlocking();
  // Add postMessage helpers to communicate with main world script
  function postDisableSend() {
    try {
      window.postMessage({ type: 'ASSISTANT_DISABLE_SEND' }, '*');
    } catch (e) { }
  }
  function postEnableSend() {
    try {
      window.postMessage({ type: 'ASSISTANT_ENABLE_SEND' }, '*');
    } catch (e) { }
  }

  // ---------- CONFIG & CACHE ----------

  let lastConfigFingerprint = "";

  function updateCachedConfig(config) {
    if (!config) return;
    // Chống biên dịch lại regex & spam console khi config không thay đổi
    try {
      const fp = JSON.stringify(config);
      if (fp === lastConfigFingerprint && cachedConfig) return;
      lastConfigFingerprint = fp;
    } catch (e) {}
    cachedConfig = config;

    const createRegex = (list) => {
      if (!list || list.length === 0) return null;
      const pattern = list
        .filter(Boolean)
        .sort((a, b) => b.length - a.length)
        .map(escapeRegExp)
        .join("|");
      return new RegExp(`(?:^|[^a-zA-Z0-9À-ỹ])(${pattern})(?=$|[^a-zA-Z0-9À-ỹ])`, "gi");
    };

    compiledData.brands = createRegex(config.allBrands || []);
    compiledData.marketplaces = createRegex(config.allMarketplaces || []);

    // Also compile forbidden words from rules
    const forbiddenList = (config.forbiddenRules?.VI || []).map(r => r.word);
    compiledData.forbidden = createRegex(forbiddenList);

    // Map to forbiddenWords for getAnalysis compatibility (supports word|exception format)
    config.forbiddenWords = (config.forbiddenRules?.VI || []).map(r =>
      r.word + (r.exception ? `|${r.exception}` : '')
    );

    compiledData.typoLookup = {};
    if (config.typoDictionary && Array.isArray(config.typoDictionary)) {
      config.typoDictionary.forEach((item) => {
        if (item.error && item.fix) compiledData.typoLookup[item.error.trim().toLowerCase()] = item.fix.trim();
      });
    }

    console.log("[Assistant Content] Updated Static Config.");

    // Build Admin Brand-to-Platform Lookup Dictionary
    compiledData.brandPlatformMap = {};

    // 1. Process brandMappings array from Admin API
    if (config.brandMappings && Array.isArray(config.brandMappings)) {
      config.brandMappings.forEach(item => {
        if (item && item.brand && item.platform) {
          const cleanB = String(item.brand).trim().toLowerCase();
          const cleanP = String(item.platform).trim().toLowerCase();
          compiledData.brandPlatformMap[cleanB] = cleanP;
          compiledData.brandPlatformMap[superClean(cleanB)] = cleanP;
        }
      });
    }

    // 2. Process brandPlatformMap object dictionary if provided
    if (config.brandPlatformMap && typeof config.brandPlatformMap === 'object') {
      Object.keys(config.brandPlatformMap).forEach(key => {
        const cleanB = key.trim().toLowerCase();
        const cleanP = String(config.brandPlatformMap[key]).trim().toLowerCase();
        compiledData.brandPlatformMap[cleanB] = cleanP;
        compiledData.brandPlatformMap[superClean(cleanB)] = cleanP;
      });
    }

    // 3. Fallback: Parse hyphens from allBrands list if available
    if (config.allBrands && Array.isArray(config.allBrands)) {
      config.allBrands.forEach(b => {
        if (b && typeof b === 'string') {
          const dashRegex = /\s*[-–—|:]\s*/;
          if (dashRegex.test(b)) {
            const parts = b.split(dashRegex);
            const brandPart = parts[0].trim().toLowerCase();
            const platformPart = parts[parts.length - 1].trim().toLowerCase();
            if (["shopee", "lazada", "tiktok", "tiki"].includes(platformPart)) {
              if (!compiledData.brandPlatformMap[brandPart]) {
                compiledData.brandPlatformMap[brandPart] = platformPart;
                compiledData.brandPlatformMap[superClean(brandPart)] = platformPart;
              }
            }
          }
        }
      });
    }

    // Process Automatic Brand Exclusion
    compiledData.allBrandsSet = new Set((config.allBrands || []).map(b => superClean(b)));
    console.log("[Assistant Content] Automated Brand Exclusion set initialized with", compiledData.allBrandsSet.size, "brands, Admin Brand Mappings:", Object.keys(compiledData.brandPlatformMap).length);

    // Trigger category hierarchy fetch if not yet loaded
    if (Object.keys(compiledData.categoryMap).length === 0) {
      fetchCategoryHierarchy();
    }


    try {
      injectGlobalMotivationMascot();
    } catch (e) {}
  }



  // ---------- UTILS ----------

  function escapeHtml(s) {
    if (s == null) return "";
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  }

  function superClean(str) {
    if (!str) return "";
    return str
      .toString()
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]/g, "")
      .trim();
  }

  function areBrandsRelated(foundBrand, contextBrand, groups) {
    if (!foundBrand || !contextBrand) return false;
    const fb = superClean(foundBrand);
    const cb = superClean(contextBrand);
    if (fb === cb || cb.includes(fb) || fb.includes(cb)) return true;

    const safeGroups = groups || [];
    for (const group of safeGroups) {
      if (!Array.isArray(group)) continue;
      const cleanMembers = group.map((m) => superClean(m));
      if (
        cleanMembers.some((m) => fb === m || fb.includes(m)) &&
        cleanMembers.some((m) => cb === m || cb.includes(m))
      ) return true;
    }
    return false;
  }

  function resolveBrandAndMarketplace(fullName) {
    let currentBrand = "general";
    let currentMarketplace = "general";
    if (!fullName) return { currentBrand, currentMarketplace, channelFullName: "" };

    const rawName = fullName.trim();
    const cleanLower = rawName.toLowerCase();
    const cleanSuper = superClean(rawName);

    // TẦNG 1: Tra cứu từ Admin Brand-to-Platform Mapping Table
    const map = compiledData.brandPlatformMap || {};
    let mappedPlatform = map[cleanLower] || map[cleanSuper];

    if (!mappedPlatform && cachedConfig?.brandMappings && Array.isArray(cachedConfig.brandMappings)) {
      const match = cachedConfig.brandMappings.find(item => {
        if (!item || (!item.brand && !item.name)) return false;
        const b = (item.brand || item.name || "").toLowerCase().trim();
        const bSuper = superClean(b);
        if (!b) return false;
        return (
          cleanLower === b ||
          cleanSuper === bSuper ||
          cleanLower.includes(b) ||
          b.includes(cleanLower) ||
          (bSuper.length >= 3 && (cleanSuper.includes(bSuper) || bSuper.includes(cleanSuper)))
        );
      });
      if (match && match.platform) mappedPlatform = match.platform.toLowerCase().trim();
    }

    if (mappedPlatform) {
      currentMarketplace = mappedPlatform;
    }

    // TẦNG 2: Tách theo ký tự phân cách (Dấu gạch ngang -, –, —, | hoặc :) để lấy đúng Brand của gian hàng
    const dashRegex = /\s*[-–—|:]\s*/;
    if (dashRegex.test(rawName)) {
      const parts = rawName.split(dashRegex);
      const brandPart = parts[0].trim();
      currentBrand = brandPart;

      if (parts.length >= 2) {
        const marketPart = parts[parts.length - 1].trim().toLowerCase();
        if (marketPart.includes("shopee")) currentMarketplace = "shopee";
        else if (marketPart.includes("lazada")) currentMarketplace = "lazada";
        else if (marketPart.includes("tiktok")) currentMarketplace = "tiktok";
        else if (marketPart.includes("tiki")) currentMarketplace = "tiki";
        else if (!mappedPlatform) currentMarketplace = marketPart;
      }
      if (mappedPlatform) currentMarketplace = mappedPlatform;
      return { currentBrand, currentMarketplace, channelFullName: rawName };
    }

    // TẦNG 3: Nhận diện từ khóa Sàn nằm trực tiếp trong tên Channel/Brand (Tiktok, Shopee, Lazada)
    currentBrand = rawName;
    if (!mappedPlatform) {
      if (cleanLower.includes("shopee") || cleanLower.includes("spe")) {
        currentMarketplace = "shopee";
      } else if (cleanLower.includes("lazada") || cleanLower.includes("lzd")) {
        currentMarketplace = "lazada";
      } else if (cleanLower.includes("tiktok") || cleanLower.includes("tts")) {
        currentMarketplace = "tiktok";
      } else if (cleanLower.includes("tiki")) {
        currentMarketplace = "tiki";
      }
    }

    return { currentBrand, currentMarketplace, channelFullName: rawName };
  }

  function getCurrentContext() {
    const host = window.location.hostname.toLowerCase();
    let currentMarketplace = "general",
      currentBrand = "general",
      customerId = "N/A",
      isExternal = true,
      channelFullName = "";

    const isManagement = CONFIG.MANAGEMENT_DOMAINS.some((d) => host.includes(d)) ||
      window.location.href.includes("test_area.html") ||
      window.location.href.includes("demo.html") ||
      window.location.protocol === "file:" ||
      window.location.protocol === "chrome-extension:";

    if (isManagement) {
      isExternal = false;

      let activeItem = null;
      for (const selector of CONFIG.ACTIVE_ITEM_SELECTORS) {
        const candidates = document.querySelectorAll(selector);
        for (const el of candidates) {
          // Tuyệt đối không lấy nhầm menu điều hướng trái (.main-menu / nav) hoặc tab lọc
          if (el.closest('.main-menu, .navigation-main, .header-navbar, .nav-tabs')) continue;
          activeItem = el;
          break;
        }
        if (activeItem) break;
      }

      // Extraction for Customer ID
      for (const selector of CONFIG.CUSTOMER_ID_SELECTORS) {
        const el = document.querySelector(selector);
        if (el) {
          customerId = el.textContent.trim().replace(/\s+/g, ' ');
          break;
        }
      }

      if (activeItem) {
        let nameElement = null;
        for (const selector of CONFIG.NAME_SELECTORS) {
          nameElement = activeItem.querySelector(selector);
          if (nameElement) break;
        }

        // Fallback: Nếu không tìm thấy nameElement qua selector, lấy text trực tiếp
        let fullName = "";
        if (nameElement) {
          fullName = (nameElement.textContent || "").trim();
        } else {
          // Thử lấy từ title hoặc text content của chính activeItem nếu nó ngắn
          fullName = (activeItem.title || activeItem.getAttribute('aria-label') || "").trim();
          if (!fullName) {
            const text = (activeItem.textContent || "").trim();
            if (text.length > 0 && text.length < 100) fullName = text;
          }
        }

        if (fullName) {
          channelFullName = fullName;
          const resolved = resolveBrandAndMarketplace(fullName);
          currentBrand = resolved.currentBrand;
          currentMarketplace = resolved.currentMarketplace;
        }

        // Nhận diện sàn từ icon logo <img> bên trong activeItem (rất quan trọng trên tab "All" của admin.onpoint.vn!)
        if (currentMarketplace === "general") {
          const imgs = activeItem.querySelectorAll('img');
          for (const img of imgs) {
            const hint = `${img.getAttribute('src') || ''} ${img.getAttribute('alt') || ''} ${img.className || ''}`.toLowerCase();
            if (hint.includes('shopee') || hint.includes('spe')) { currentMarketplace = 'shopee'; break; }
            if (hint.includes('lazada') || hint.includes('lzd')) { currentMarketplace = 'lazada'; break; }
            if (hint.includes('tiktok') || hint.includes('tts')) { currentMarketplace = 'tiktok'; break; }
            if (hint.includes('tiki')) { currentMarketplace = 'tiki'; break; }
          }
        }
      }

      // Fallback 1: kiểm tra URL (VD: /live_chat/shopee/..., /live_chat/tiktok/..., /live_chat/lazada/...)
      if (currentMarketplace === "general") {
        const pathLower = window.location.pathname.toLowerCase();
        if (pathLower.includes('/shopee')) currentMarketplace = 'shopee';
        else if (pathLower.includes('/lazada')) currentMarketplace = 'lazada';
        else if (pathLower.includes('/tiktok')) currentMarketplace = 'tiktok';
        else if (pathLower.includes('/tiki')) currentMarketplace = 'tiki';
      }

      // Fallback 2: kiểm tra các tab sàn đang active trên admin.onpoint.vn
      if (currentMarketplace === "general") {
        const activeTab = document.querySelector(".ant-tabs-tab-active, .tab-item.active, .nav-link.active, .btn-primary.active");
        if (activeTab) {
          const tabText = activeTab.textContent.toLowerCase();
          if (tabText.includes("shopee")) currentMarketplace = "shopee";
          else if (tabText.includes("lazada")) currentMarketplace = "lazada";
          else if (tabText.includes("tiktok")) currentMarketplace = "tiktok";
          else if (tabText.includes("tiki")) currentMarketplace = "tiki";
        }
      }
    }

    return { currentBrand, currentMarketplace, customerId, isExternal, channelFullName };
  }

  // ---------- CATEGORY HIERARCHY ----------

  async function fetchCategoryHierarchy() {
    chrome.storage.sync.get(['macroAuthToken'], async (data) => {
      const token = data.macroAuthToken;
      if (!token) return;

      try {
        const response = await fetch(`${MACRO_API_BASE_URL}/categories`, {
          headers: { 'Authorization': `Bearer ${token}` }
        });
        if (response.status === 401) {
          chrome.storage.sync.remove(['macroAuthToken']);
          return;
        }
        if (!response.ok) return;
        const categories = await response.json();

        // Build map: ID -> { name, parentId }
        const newMap = {};
        categories.forEach(cat => {
          newMap[cat._id] = {
            name: cat.name,
            parentId: cat.parent // parent ID
          };
        });
        compiledData.categoryMap = newMap;
        console.log("[Assistant Content] Category hierarchy loaded:", Object.keys(newMap).length, "items");
      } catch (err) {
        console.error("[Assistant Content] Error fetching categories:", err);
      }
    });
  }

  /**
   * Recursively checks if a category belongs to a DIFFERENT brand than the current one.
   * If any category name in the lineage is a known Brand (in allBrandsSet) 
   * AND it doesn't match the current Brand, return true (Exclude).
   */
  /**
   * Recursively checks if a category is allowed in the current context.
   * Allowed if:
   * 1. It is a "General" category (Macro Chung, General, etc.)
   * 2. It matches current brand or parent lineage matches current brand.
   * 3. It is explicitly mapped via Category Channel Mappings.
   * 4. Otherwise allowed unless it explicitly belongs to a DIFFERENT brand.
   */
  function isCategoryAllowedForBrand(categoryObjOrId, currentBrandClean, categoryName = null, context = null) {
    if (!currentBrandClean || currentBrandClean === "general") return true;

    // 1. Extract category name and parent object/ID
    let catName = categoryName;
    let parentObj = null;

    if (typeof categoryObjOrId === 'object' && categoryObjOrId !== null) {
      catName = catName || categoryObjOrId.name;
      parentObj = categoryObjOrId.parent;
    } else if (categoryObjOrId && compiledData.categoryMap && compiledData.categoryMap[categoryObjOrId]) {
      catName = catName || compiledData.categoryMap[categoryObjOrId].name;
      parentObj = compiledData.categoryMap[categoryObjOrId].parentId;
    }

    if (catName) {
      const cn = superClean(catName);
      // 1. General categories always allowed
      if (cn.includes("chung") || cn.includes("general") || cn === "tatca") return true;

      // 2. Check if category name matches current brand
      if (areBrandsRelated(cn, currentBrandClean, cachedConfig?.brandGroups)) {
        return true;
      }

      // 3. Check Category Channel Mappings
      if (cachedConfig?.categoryChannelMappings && Array.isArray(cachedConfig.categoryChannelMappings)) {
        const catIdStr = typeof categoryObjOrId === 'string' ? categoryObjOrId : (categoryObjOrId?._id?.toString() || '');
        const channelFullName = context?.channelFullName || context?.fullName || '';
        const curBrand = context?.currentBrand || '';

        const mapping = cachedConfig.categoryChannelMappings.find(m => {
          if (catIdStr && m.categoryId && m.categoryId.toString() === catIdStr) return true;
          if (m.categoryName && superClean(m.categoryName) === cn) return true;
          return false;
        });

        if (mapping) {
          if (mapping.isAllChannels) return true;
          if (Array.isArray(mapping.appliedChannels) && mapping.appliedChannels.length > 0) {
            const isMatch = mapping.appliedChannels.some(ch => {
              if (!ch) return false;
              const cleanCh = ch.toLowerCase().trim();
              const cleanChSuper = superClean(ch);
              const cleanFull = channelFullName.toLowerCase().trim();
              const cleanFullSuper = superClean(channelFullName);
              const cleanCurBrand = curBrand.toLowerCase().trim();
              const cleanCurBrandSuper = superClean(curBrand);

              return (
                cleanFull === cleanCh ||
                cleanFullSuper === cleanChSuper ||
                cleanFull.includes(cleanCh) ||
                cleanCh.includes(cleanFull) ||
                cleanCurBrand === cleanCh ||
                cleanCurBrandSuper === cleanChSuper ||
                cleanCurBrand.includes(cleanCh) ||
                cleanCh.includes(cleanCurBrand) ||
                (cleanChSuper.length >= 3 && (cleanFullSuper.includes(cleanChSuper) || cleanChSuper.includes(cleanFullSuper)))
              );
            });
            if (isMatch) return true;
          }
        }
      }
    }

    // 2. Recurse to parent category
    if (parentObj) {
      return isCategoryAllowedForBrand(parentObj, currentBrandClean, null, context);
    }

    // STRICT WHITELIST: Khong thuoc Macro chung, khong khop Brand hien tai, khong duoc map trong Admin -> TU CHOI
    return false;
  }



  function escapeRegExp(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  // ---------- UI init / listeners ----------

  function createUIElements() {
    if (document.getElementById("assistant-suggestion-panel")) {
      suggestionPanel = document.getElementById("assistant-suggestion-panel");
      assistantOverlay = document.getElementById("assistant-overlay");
      return;
    }

    // Create Panel
    suggestionPanel = document.createElement("div");
    suggestionPanel.id = "assistant-suggestion-panel";
    document.body.appendChild(suggestionPanel);

    // Create Overlay (append after panel for sibling CSS selectors)
    assistantOverlay = document.createElement("div");
    assistantOverlay.id = "assistant-overlay";
    assistantOverlay.style.cssText = `
      display: none;
      position: fixed;
      top: 0;
      left: 0;
      width: 100vw;
      height: 100vh;
      background: transparent;
      z-index: 9999998;
    `;
    assistantOverlay.addEventListener("click", hideUI);
    document.body.appendChild(assistantOverlay);
  }



  function attachListeners(element) {
    if (!element || element.dataset.assistantAttached) return;
    element.dataset.assistantAttached = "true";

    element.addEventListener("input", handleInput);
    // Enter blocking is handled centrally at window capture phase (earlier than any Vue/React handler)
  }

  // ---------- DISPLAY MODE & EYE CARE SYSTEM ----------
  function applyDimmerFilter(dimmerVal) {
    let overlay = document.getElementById("assistant-dimmer-overlay");
    const val = parseInt(dimmerVal, 10) || 100;
    
    if (val >= 100) {
      if (overlay) overlay.style.display = "none";
      return;
    }
    
    if (!overlay) {
      overlay = document.createElement("div");
      overlay.id = "assistant-dimmer-overlay";
      overlay.style.cssText = "position: fixed; inset: 0; pointer-events: none; z-index: 999999; transition: background 0.2s ease;";
      (document.body || document.documentElement).appendChild(overlay);
    }
    
    const opacity = (100 - val) / 100 * 0.65;
    overlay.style.background = `rgba(0, 0, 0, ${opacity})`;
    overlay.style.display = "block";
  }

  const DARK_PRESETS = {
    midnight: { bg: '#0b0f19', panel: '#1e293b', sidebar: '#0f172a', accent: '#0071e3' },
    oled: { bg: '#000000', panel: '#121212', sidebar: '#080808', accent: '#10b981' },
    cyber: { bg: '#050b14', panel: '#111a2e', sidebar: '#0a1220', accent: '#06b6d4' },
    bronze: { bg: '#181311', panel: '#26201c', sidebar: '#1e1815', accent: '#f59e0b' }
  };

  const ACCENT_COLORS = {
    indigo: '#0071e3',
    emerald: '#10b981',
    cyan: '#06b6d4',
    amber: '#f59e0b'
  };

  let cachedPreset = 'midnight';
  let cachedAccent = 'indigo';
  let cachedFontSize = '15';

  function syncDarkCssVars() {
    const html = document.documentElement;
    if (!html.classList.contains('assistant-dark-mode')) {
      html.style.removeProperty('--assistant-bg');
      html.style.removeProperty('--assistant-panel');
      html.style.removeProperty('--assistant-sidebar');
      html.style.removeProperty('--assistant-accent');
      return;
    }
    const preset = DARK_PRESETS[cachedPreset] || DARK_PRESETS.midnight;
    const accentHex = ACCENT_COLORS[cachedAccent] || preset.accent;
    html.style.setProperty('--assistant-bg', preset.bg);
    html.style.setProperty('--assistant-panel', preset.panel);
    html.style.setProperty('--assistant-sidebar', preset.sidebar);
    html.style.setProperty('--assistant-accent', accentHex);
  }

  function applyDisplayMode(mode, dimmer = 100) {
    let effectiveMode = mode || 'light';
    if (effectiveMode === 'auto') {
      const hour = new Date().getHours();
      effectiveMode = (hour >= 18 || hour < 6) ? 'dark' : 'light';
    }

    const html = document.documentElement;
    const body = document.body;

    if (effectiveMode === 'dark') {
      html.classList.add('assistant-dark-mode');
      html.classList.remove('assistant-sepia-mode');
      if (body) {
        body.classList.add('assistant-dark-mode');
        body.classList.remove('assistant-sepia-mode');
      }
    } else if (effectiveMode === 'sepia') {
      html.classList.add('assistant-sepia-mode');
      html.classList.remove('assistant-dark-mode');
      if (body) {
        body.classList.add('assistant-sepia-mode');
        body.classList.remove('assistant-dark-mode');
      }
    } else {
      html.classList.remove('assistant-dark-mode', 'assistant-sepia-mode');
      if (body) {
        body.classList.remove('assistant-dark-mode', 'assistant-sepia-mode');
      }
    }

    syncDarkCssVars();
    applyDimmerFilter(dimmer);
  }

  function showThemeToast(msg) {
    let toast = document.querySelector('.assistant-theme-toast');
    if (toast) toast.remove();
    toast = document.createElement('div');
    toast.className = 'assistant-theme-toast';
    toast.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"></path></svg> <span>' + msg + '</span>';
    document.body.appendChild(toast);
    setTimeout(() => { if (toast) toast.remove(); }, 2500);
  }

  function applyDarkModePreset(presetKey) {
    if (presetKey && DARK_PRESETS[presetKey]) cachedPreset = presetKey;
    const html = document.documentElement;
    html.classList.remove('preset-midnight', 'preset-oled', 'preset-cyber', 'preset-bronze');
    html.classList.add('preset-' + cachedPreset);
    syncDarkCssVars();
  }

  function applyThemeAccent(accent) {
    if (accent && ACCENT_COLORS[accent]) cachedAccent = accent;
    syncDarkCssVars();
  }

  function applyChatFontSize(fontSize) {
    if (fontSize) cachedFontSize = String(fontSize);
    const styleId = 'assistant-font-size-style';
    let styleEl = document.getElementById(styleId);
    if (cachedFontSize === '15') {
      if (styleEl) styleEl.remove();
      return;
    }
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = styleId;
      (document.head || document.documentElement).appendChild(styleEl);
    }
    styleEl.textContent = `
      .chat-content, .chat-content p, .message__content, .hermes-title, .chat-users__room p, .chat-users__item p, #chat-input, textarea {
        font-size: ${cachedFontSize}px !important;
      }
    `;
  }

  function applyAllowCopyFeature(enabled) {
    cachedAllowCopy = enabled !== false;
    const styleId = "assistant-allow-copy-style";
    let styleEl = document.getElementById(styleId);

    const isTikTokShop = window.location.hostname.includes("tiktok.com");

    if (cachedAllowCopy && isTikTokShop) {
      if (!styleEl) {
        styleEl = document.createElement("style");
        styleEl.id = styleId;
        styleEl.textContent = `
          html, body, div, span, applet, object, iframe, h1, h2, h3, h4, h5, h6, p, blockquote, pre, a, abbr, acronym, address, big, cite, code, del, dfn, em, img, ins, kbd, q, s, samp, small, strike, strong, sub, sup, tt, var, b, u, i, center, dl, dt, dd, ol, ul, li, fieldset, form, label, legend, table, caption, tbody, tfoot, thead, tr, th, td, article, aside, canvas, details, embed, figure, figcaption, footer, header, hgroup, menu, nav, output, ruby, section, summary, time, mark, audio, video, input, textarea, select, button, * {
            -webkit-user-select: text !important;
            -moz-user-select: text !important;
            -ms-user-select: text !important;
            user-select: text !important;
            -webkit-touch-callout: default !important;
          }
        `;
        (document.head || document.documentElement).appendChild(styleEl);
      }

      if (!window.assistantTikTokUnblockInterval) {
        window.assistantTikTokUnblockInterval = setInterval(() => {
          if (!cachedAllowCopy) return;
          const blockedEls = document.querySelectorAll('[style*="user-select"]');
          blockedEls.forEach(el => {
            if (el.style.userSelect === 'none' || el.style.webkitUserSelect === 'none') {
              el.style.setProperty('user-select', 'text', 'important');
              el.style.setProperty('-webkit-user-select', 'text', 'important');
            }
          });
        }, 1000);
      }
    } else {
      if (styleEl) styleEl.remove();
      if (window.assistantTikTokUnblockInterval) {
        clearInterval(window.assistantTikTokUnblockInterval);
        window.assistantTikTokUnblockInterval = null;
      }
    }
  }

  // Auto Copy on Text Selection (Copy-on-Select) - Strictly constrained to TikTok Shop domain
  let lastCopiedText = "";
  document.addEventListener("mouseup", function(e) {
    if (!cachedAllowCopy) return;

    // Strict Domain Guard: Only allow text selection auto-copy on TikTok Shop domain (shop.tiktok / tiktok.com)
    const isTikTokShop = window.location.hostname.includes("tiktok.com") || window.location.hostname.includes("shop.tiktok");
    if (!isTikTokShop) return;

    setTimeout(() => {
      const selection = window.getSelection();
      const text = selection ? selection.toString().trim() : "";

      if (text && text.length > 0 && text !== lastCopiedText) {
        lastCopiedText = text;

        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(() => {
            showThemeToast("Đã tự động sao chép văn bản! 📋");
          }).catch(() => {
            try {
              document.execCommand("copy");
              showThemeToast("Đã tự động sao chép văn bản! 📋");
            } catch (err) {}
          });
        } else {
          try {
            document.execCommand("copy");
            showThemeToast("Đã tự động sao chép văn bản! 📋");
          } catch (err) {}
        }
      }
    }, 50);
  });

  // Global event interceptor for Clean Paste
  document.addEventListener('paste', function(e) {
    if (!cachedCleanPaste) return;
    const target = e.target || document.activeElement;
    const isChatInput = target && (
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'INPUT' ||
      target.isContentEditable ||
      target.getAttribute('contenteditable') === 'true' ||
      target.closest('[contenteditable="true"]') ||
      target.closest('.ql-editor') ||
      target.closest('.chat-input') ||
      target.closest('.shopee-text-area__content') ||
      target.closest('.chat-app-window')
    );

    if (isChatInput) {
      const pasteText = (e.clipboardData || window.clipboardData)?.getData('text');
      if (pasteText) {
        // 1. Chuẩn hóa xuống dòng (\r\n -> \n)
        const normalized = pasteText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        
        // 2. Tách từng dòng, xóa khoảng trắng thừa ở mỗi dòng và loại bỏ toàn bộ các dòng trống thừa
        const cleaned = normalized
          .split('\n')
          .map(line => line.replace(/[ \t]{2,}/g, ' ').trim())
          .filter(line => line.length > 0)
          .join('\n');

        if (cleaned !== pasteText) {
          e.preventDefault();
          let success = false;
          try {
            success = document.execCommand && document.execCommand('insertText', false, cleaned);
          } catch (err) {}

          if (!success) {
            if (target.tagName === 'TEXTAREA' || (target.tagName === 'INPUT' && target.type === 'text')) {
              const start = target.selectionStart || 0;
              const end = target.selectionEnd || 0;
              const val = target.value || "";
              target.value = val.substring(0, start) + cleaned + val.substring(end);
              target.selectionStart = target.selectionEnd = start + cleaned.length;
              target.dispatchEvent(new Event('input', { bubbles: true }));
            } else if (target.isContentEditable || target.closest('[contenteditable="true"]')) {
              const editable = target.isContentEditable ? target : target.closest('[contenteditable="true"]');
              const selection = window.getSelection();
              if (selection && selection.rangeCount > 0) {
                const range = selection.getRangeAt(0);
                range.deleteContents();
                const textNode = document.createTextNode(cleaned);
                range.insertNode(textNode);
                range.setStartAfter(textNode);
                range.setEndAfter(textNode);
                selection.removeAllRanges();
                selection.addRange(range);
                editable.dispatchEvent(new Event('input', { bubbles: true }));
              }
            }
          }
        }
      }
    }
  }, true);

  // Global event interceptor for Auto-Capitalize First Letter
  document.addEventListener('input', function(e) {
    if (!cachedAutoCapitalize) return;
    const target = e.target;
    if (target && (target.tagName === 'TEXTAREA' || (target.tagName === 'INPUT' && target.type === 'text'))) {
      const val = target.value;
      if (val.length === 1 && /[a-z]/.test(val)) {
        target.value = val.toUpperCase();
      } else if (val.length > 1) {
        const newText = val.replace(/([.!?]\s+)([a-z])/g, (m, p1, p2) => p1 + p2.toUpperCase());
        if (newText !== val) {
          const start = target.selectionStart;
          const end = target.selectionEnd;
          target.value = newText;
          target.setSelectionRange(start, end);
        }
      }
    }
  }, true);

  // Read initial theme mode, dimmer, preset, accent, font size & feature toggles
  chrome.storage.sync.get(['themeMode', 'dimmerValue', 'darkModePreset', 'themeAccent', 'chatFontSize', 'allowCopy', 'autoCapitalize', 'cleanPaste'], (data) => {
    applyDisplayMode(data.themeMode || 'light', data.dimmerValue || 100);
    if (data.darkModePreset) applyDarkModePreset(data.darkModePreset);
    if (data.themeAccent) applyThemeAccent(data.themeAccent);
    if (data.chatFontSize) applyChatFontSize(data.chatFontSize);
    applyAllowCopyFeature(data.allowCopy);
    cachedAutoCapitalize = data.autoCapitalize !== false;
    cachedCleanPaste = data.cleanPaste !== false;
  });

  // Hotkey Alt + Shift + D (Day/Night) & Alt + M / Ctrl + Space (Quick Macro Spotlight)
  window.addEventListener("keydown", (e) => {
    if (e.altKey && e.shiftKey && (e.code === "KeyD" || e.key === "D" || e.key === "d")) {
      chrome.storage.sync.get(['themeMode', 'dimmerValue'], (data) => {
        const current = data.themeMode || 'light';
        const nextMode = current === 'dark' ? 'light' : 'dark';
        const currentDimmer = data.dimmerValue || 100;
        chrome.storage.sync.set({ themeMode: nextMode }, () => {
          applyDisplayMode(nextMode, currentDimmer);
          showThemeToast(nextMode === 'dark' ? 'Đã bật Chế độ Ban Đêm' : 'Đã bật Chế độ Ban Ngày');
        });
      });
      return;
    }

    const hk = userMacroHotkey || { altKey: true, ctrlKey: false, shiftKey: false, code: 'KeyM' };
    const isCustomMacroHotkey =
      e.code === hk.code &&
      Boolean(e.altKey) === Boolean(hk.altKey) &&
      Boolean(e.ctrlKey) === Boolean(hk.ctrlKey) &&
      Boolean(e.shiftKey) === Boolean(hk.shiftKey) &&
      !e.metaKey;
    const isCtrlSpace = e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey && e.code === "Space";
    if (isCustomMacroHotkey || isCtrlSpace) {
      e.preventDefault();
      e.stopPropagation();
      if (macroSearchOverlay && macroSearchOverlay.style.display === "block") {
        closeMacroSearchOverlay();
        currentActiveTextarea?.focus?.();
      } else {
        const triggerBtn = document.querySelector(".assistant-quick-macro-trigger") || currentActiveTextarea || document.body;
        openMacroSearchOverlay(triggerBtn);
      }
    }
  }, true);

  // ---------- INIT ----------

  chrome.storage.local.get("remoteConfig", (data) => {
    if (data.remoteConfig) {
      updateCachedConfig(data.remoteConfig);
    }
  });

  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === "CONFIG_UPDATED") {
      updateCachedConfig(request.config);
      return;
    }
    if (request.action === "THEME_MODE_CHANGED") {
      applyDisplayMode(request.mode, request.dimmer);
      return;
    }
    if (request.action === "PRESET_CHANGED") {
      applyDarkModePreset(request.preset);
      return;
    }
    if (request.action === "ACCENT_CHANGED") {
      applyThemeAccent(request.accent);
      return;
    }
    if (request.action === "FONT_SIZE_CHANGED") {
      applyChatFontSize(request.fontSize);
      return;
    }
    if (request.action === "ALLOW_COPY_CHANGED") {
      applyAllowCopyFeature(request.allowCopy);
      return;
    }
    if (request.action === "AUTO_CAPITALIZE_CHANGED") {
      cachedAutoCapitalize = request.autoCapitalize !== false;
      return;
    }
    if (request.action === "CLEAN_PASTE_CHANGED") {
      cachedCleanPaste = request.cleanPaste !== false;
      return;
    }
  });

  // Theo dõi phần tử chat đang active một cách chủ động
  document.addEventListener("focusin", (e) => {
    const el = e.target;
    if (el && el.id === "chat-input") {
      currentActiveTextarea = el;
    }
  }, true);

  function checkMacroConnectionStatusLabel() {
    try {
      if (typeof chrome === 'undefined' || !chrome.runtime?.id) return;
    } catch (e) { return; }

    const targetDiv = Array.from(document.querySelectorAll(".justify-content-end.d-flex.col")).find(div => {
      return div.querySelector("svg polyline[points='15 3 21 3 21 9']") || div.querySelector("svg polyline[points='15 3 21 3 21 9']");
    });

    if (!targetDiv) return;

    chrome.storage.sync.get(['macroAuthToken'], (data) => {
      const isLoggedOut = !data.macroAuthToken;
      let warningLabel = targetDiv.querySelector(".assistant-macro-warning-label");

      if (isLoggedOut) {
        if (!warningLabel) {
          warningLabel = document.createElement("span");
          warningLabel.className = "assistant-macro-warning-label";
          warningLabel.style.cssText = "color: #ff3b30; font-size: 12px; font-weight: 700; margin-right: 12px; display: inline-flex; align-items: center; gap: 4px; background: rgba(255, 59, 48, 0.08); padding: 4px 10px; border-radius: 6px; border: 1px solid rgba(255, 59, 48, 0.15); animation: assistant-pulse-opacity 1.5s infinite ease-in-out; align-self: center;";
          warningLabel.innerHTML = "⚠️ Cần đăng nhập để kết nối macro";

          if (!document.getElementById("assistant-pulse-opacity-style")) {
            const style = document.createElement("style");
            style.id = "assistant-pulse-opacity-style";
            style.textContent = "@keyframes assistant-pulse-opacity { 0%, 100% { opacity: 0.7; } 50% { opacity: 1; } }";
            document.head.appendChild(style);
          }

          targetDiv.insertBefore(warningLabel, targetDiv.firstChild);
        }
      } else {
        if (warningLabel) {
          warningLabel.remove();
        }
      }
    });
  }

  let lastConfigFetchTime = 0;
  function checkAutoReloadConfig() {
    // Chỉ chạy ở frame chính (tránh iframe spam) và giãn chu kỳ lên 5 phút (background alarm cũng tự đồng bộ)
    if (window !== window.top) return;
    const now = Date.now();
    if (now - lastConfigFetchTime > 300000) {
      lastConfigFetchTime = now;
      try {
        if (typeof chrome !== 'undefined' && chrome.runtime?.id) {
          chrome.runtime.sendMessage({ action: "reloadConfig" }).catch(() => {});
        }
      } catch (e) {}
    }
  }

  function scan() {
    const chatInput = document.getElementById("chat-input");
    if (chatInput) attachListeners(chatInput);
    injectMacroToolbarButton(); // Tích hợp vào thanh công cụ chat
    injectGlobalMotivationMascot(); // Tích hợp vào Navbar Mobile (nếu có)
    checkMacroConnectionStatusLabel(); // Kiểm tra hiển thị trạng thái kết nối Macro
    checkAutoReloadConfig(); // Tự động làm mới config từ xa 15s/lần
  }
  setInterval(scan, 2000);

  // --- QUICK MACRO INTEGRATION ---

  function applyPronounChange(targetPronoun) {
    const ctx = getCurrentContext();
    const sessionKey = `${ctx.currentBrand}-${ctx.currentMarketplace}-${ctx.customerId}`;
    sessionPronounPrefs[sessionKey] = targetPronoun;

    // 1. Update text in active textarea if any
    findActiveTextarea();

    if (currentActiveTextarea) {
      const isEditable = currentActiveTextarea.isContentEditable;
      const currentText = isEditable ? currentActiveTextarea.innerText : currentActiveTextarea.value;
      const newText = translatePronouns(currentText, targetPronoun);

      if (currentText !== newText) {
        if (isEditable) {
          // For contenteditable, try to preserve cursor if possible, but simplest is full replace for this feature
          currentActiveTextarea.innerText = newText;
        } else {
          const start = currentActiveTextarea.selectionStart;
          const end = currentActiveTextarea.selectionEnd;
          currentActiveTextarea.value = newText;
          currentActiveTextarea.selectionStart = start;
          currentActiveTextarea.selectionEnd = end;
        }
        currentActiveTextarea.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }

    // 2. Update UI (highlight active button)
    document.querySelectorAll(".assistant-pronoun-quick-btn").forEach(btn => {
      btn.classList.toggle("active", btn.dataset.pronoun === targetPronoun);
    });
  }

  function findActiveTextarea() {
    if (currentActiveTextarea && document.contains(currentActiveTextarea)) return;

    // 1. Try currently focused element
    const focused = document.activeElement;
    if (focused && (focused.tagName === "TEXTAREA" || focused.isContentEditable)) {
      currentActiveTextarea = focused;
      return;
    }

    // 2. Shopee & Lazada Specific Selectors (Priority)
    const chatSelectors = [
      ".shopee-text-area__content",             // Shopee contenteditable
      "textarea.shopee-text-area__input",       // Shopee textarea fallback
      ".chat-input-container [contenteditable]", // Lazada
      ".next-input textarea",                   // Lazada fallback
      ".composer textarea",                     // Generic admin tools
      ".editor-container [contenteditable]",    // Generic editor
      "[role='textbox']"                        // Accessibility standard
    ];

    for (const sel of chatSelectors) {
      const found = document.querySelectorAll(sel);
      if (found.length > 0) {
        // Pick the last one found as it's typically the main chat composer at the bottom
        currentActiveTextarea = found[found.length - 1];
        return;
      }
    }

    // 3. Try to find near the toolbar
    const toolbar = document.querySelector(".text-left.d-flex.align-items-center.gap-2.col");
    if (toolbar) {
      const parentChat = toolbar.closest(".chat-container, .chat-box, .composer, .editor-container, .messenger-box") || toolbar.parentElement.parentElement;
      if (parentChat) {
        currentActiveTextarea = parentChat.querySelector("textarea") || parentChat.querySelector("[contenteditable='true']");
        if (currentActiveTextarea) return;
      }
    }

    // 4. Fallback: last textarea/contenteditable on page
    const all = document.querySelectorAll("textarea, [contenteditable='true']");
    if (all.length > 0) currentActiveTextarea = all[all.length - 1];
  }


  function injectMacroToolbarButton() {
    // Target: Thanh công cụ chat mà user đã gửi HTML
    const toolbar = document.querySelector(".text-left.d-flex.align-items-center.gap-2.col");
    if (!toolbar) return;

    const parent = toolbar.parentElement;
    if (!parent) return;

    if (parent.querySelector(".assistant-toolbar-container")) return;

    // Giữ cho toolbar của React không tự động giãn ra
    toolbar.style.setProperty("flex", "0 0 auto", "important");
    toolbar.style.setProperty("width", "auto", "important");

    const assistantContainer = document.createElement("div");
    // Gán class 'col' cho container của chúng ta để nó chiếm phần không gian còn lại
    // d-flex và gap-2 giúp các nút bên trong tự động căn trái sát với toolbar cũ
    assistantContainer.className = "assistant-toolbar-container d-flex align-items-center gap-2 col";
    
    parent.insertBefore(assistantContainer, toolbar.nextSibling);

    const span = document.createElement("span");
    span.className = "cursor-pointer assistant-quick-macro-trigger";
    span.title = "Tìm kiếm Macro";

    // Icon SVG đồng bộ với style hệ thống của user (text-black-50, stroke-width 2)
    span.innerHTML = `
      <svg xmlns="http://www.w3.org/2000/svg" width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="text-black-50" style="margin-top: 3px;">
        <circle cx="12" cy="12" r="10"></circle>
        <circle cx="12" cy="12" r="3"></circle>
        <line x1="12" y1="2" x2="12" y2="4"></line>
        <line x1="12" y1="20" x2="12" y2="22"></line>
        <line x1="2" y1="12" x2="4" y2="12"></line>
        <line x1="20" y1="12" x2="22" y2="12"></line>
      </svg>
    `;

    span.style.marginLeft = "4px";
    span.addEventListener("click", (e) => {
      e.stopPropagation();
      openMacroSearchOverlay(span);
    });

    assistantContainer.appendChild(span);

    // --- Pronoun Buttons ---
    const ctx = getCurrentContext();
    const sessionKey = `${ctx.currentBrand}-${ctx.currentMarketplace}-${ctx.customerId}`;
    const activePronoun = sessionPronounPrefs[sessionKey] || "anh/chị";

    const pronouns = ["Anh/Chị", "Anh", "Chị"];
    pronouns.forEach(p => {
      const pBtn = document.createElement("span");
      pBtn.className = "assistant-pronoun-quick-btn";
      const pVal = p.toLowerCase();
      if (pVal === activePronoun) pBtn.classList.add("active");
      pBtn.dataset.pronoun = pVal;
      pBtn.innerText = p;
      pBtn.title = `Chốt danh xưng: ${p}`;

      pBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        applyPronounChange(pVal);
      });
      assistantContainer.appendChild(pBtn);
    });

    // --- Toolbar Warning Status ---
    const statusPill = document.createElement("div");
    statusPill.id = "assistant-toolbar-status";
    statusPill.className = "assistant-toolbar-status";
    statusPill.style.display = "none";

    statusPill.addEventListener("mouseenter", () => {
      if (currentAnalysis) {
        if (suggestionHideTimer) clearTimeout(suggestionHideTimer);
        showSuggestionPanel(currentAnalysis, true); // True for isHoverMode
      }
    });

    statusPill.addEventListener("mouseleave", () => {
      if (currentAnalysis) {
        suggestionHideTimer = setTimeout(() => {
          if (!isPanelHovered) hideUI();
        }, 400);
      }
    });


    assistantContainer.appendChild(statusPill);
  }

  // --- MOTIVATION CONFIG & DYNAMIC ROTATION ---
  const DEFAULT_MOTIVATION_MESSAGES = [
    "Chào khách hàng đầu ngày thật tươi tắn nhé!",
    "Sử dụng đúng danh xưng giúp khách hàng cảm thấy được tôn trọng!",
    "Hãy luôn đồng cảm, khách hàng sẽ rất trân trọng đó!",
    "Nhớ kiểm tra lịch sử chat và đơn hàng trước khi tư vấn nhé!",
    "Hãy soát lại ticket thật kỹ trước khi gửi SWAT bạn nhé!",
    "Điền đầy đủ thông tin khi tạo ticket khiếu nại nhé!",
    "Cố gắng lên nào, bạn đang làm rất tốt công việc của mình đó!",
    "Một nụ cười của khách hàng là niềm vui của chúng ta!"
  ];
  let currentMotivationIdx = 0;
  let motivationInterval = null;

  function getActiveMotivationList() {
    const config = cachedConfig?.motivationConfig;
    // Fallback if config or messages array is absent or empty
    if (!config || !Array.isArray(config.messages) || config.messages.length === 0) {
      return DEFAULT_MOTIVATION_MESSAGES;
    }

    let active = config.messages.filter(m => m && (m.isActive ?? true));
    // If messages list is defined but all items were manually disabled by admin, return empty array []
    if (active.length === 0) {
      return [];
    }

    if (config.displayMode === 'time_based') {
      const hour = new Date().getHours();
      let slot = 'all';
      if (hour >= 6 && hour < 12) slot = 'morning';
      else if (hour >= 12 && hour < 18) slot = 'afternoon';
      else slot = 'evening';

      const filteredBySlot = active.filter(m => !m.timeSlot || m.timeSlot === 'all' || m.timeSlot === slot);
      if (filteredBySlot.length > 0) active = filteredBySlot;
    }

    return active.map(m => (typeof m === 'string' ? m : m.text)).filter(Boolean);
  }

  function safeInsertNode(parent, newChild, targetChild) {
    if (!parent || !newChild) return;
    try {
      if (targetChild && targetChild.parentNode) {
        targetChild.parentNode.insertBefore(newChild, targetChild);
        return;
      }
    } catch (e) {}
    try {
      parent.appendChild(newChild);
    } catch (e) {}
  }

  function injectGlobalMotivationMascot() {
    const motiConfig = cachedConfig?.motivationConfig;

    // Target exact #navbar-mobile container provided by user HTML snippet
    let navbarMobile = document.getElementById("navbar-mobile") || 
                       document.querySelector(".navbar-collapse") || 
                       document.querySelector(".navbar-container .content") || 
                       document.querySelector(".navbar-container") || 
                       document.querySelector("nav");
                 
    if (!navbarMobile) return;

    let container = document.getElementById("assistant-motivation-section");
    const messages = getActiveMotivationList();

    // Check master enable switch & active messages count
    if ((motiConfig && motiConfig.isEnabled === false) || messages.length === 0) {
      if (container) {
        container.style.display = "none";
      }
      return;
    }

    const theme = motiConfig?.theme || 'indigo';
    const showMascot = motiConfig?.showMascot ?? true;
    const intervalMs = (motiConfig?.intervalSeconds || 12) * 1000;

    const rightUserList = navbarMobile.querySelector(".navbar-nav-user") || 
                          navbarMobile.querySelector("ul.float-right");

    if (!container) {
      container = document.createElement("div");
      container.id = "assistant-motivation-section";
      container.style.transition = "opacity 0.5s ease";
      container.style.flex = "1";
      container.style.display = "flex";
      container.style.justifyContent = "center";
      container.style.alignItems = "center";
      container.style.margin = "0 15px";

      if (rightUserList && rightUserList.parentNode === navbarMobile) {
        navbarMobile.insertBefore(container, rightUserList);
      } else {
        safeInsertNode(navbarMobile, container, rightUserList);
      }
    } else if (container.parentElement !== navbarMobile) {
      if (rightUserList && rightUserList.parentNode === navbarMobile) {
        navbarMobile.insertBefore(container, rightUserList);
      } else {
        safeInsertNode(navbarMobile, container, rightUserList);
      }
    }

    const THEME_PALETTES = {
      indigo: { bg: 'rgba(238, 242, 255, 0.95)', border: 'rgba(199, 210, 254, 0.8)', text: '#3730a3', mascot: '#6366f1' },
      emerald: { bg: 'rgba(236, 253, 245, 0.95)', border: 'rgba(167, 243, 208, 0.8)', text: '#065f46', mascot: '#10b981' },
      sunset: { bg: 'rgba(255, 247, 237, 0.95)', border: 'rgba(254, 215, 170, 0.8)', text: '#9a3412', mascot: '#f97316' },
      cyber: { bg: 'rgba(15, 23, 42, 0.95)', border: 'rgba(56, 189, 248, 0.5)', text: '#38bdf8', mascot: '#06b6d4', shadow: '0 0 15px rgba(6,182,212,0.3)' },
      minimal: { bg: 'rgba(248, 250, 252, 0.95)', border: 'rgba(226, 232, 240, 0.8)', text: '#334155', mascot: '#64748b' }
    };

    const palette = THEME_PALETTES[theme] || THEME_PALETTES.indigo;

    container.className = `assistant-motivation-container assistant-navbar-motivation theme-${theme}`;
    container.style.display = "flex";
    container.style.opacity = "1";

    let bubble = container.querySelector("#assistant-motivation-text");
    let mascotWrapper = container.querySelector(".assistant-mascot-wrapper");
    let mascotSvg = container.querySelector(".assistant-mascot");

    if (!bubble) {
      container.innerHTML = `
        <div class="assistant-motivation-bubble nav-mode" id="assistant-motivation-text" style="opacity: 1; transition: opacity 0.5s ease;"></div>
        <span class="cursor-pointer assistant-mascot-wrapper" style="display: ${showMascot ? 'inline-flex' : 'none'};">
          <svg class="assistant-mascot" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <rect x="4" y="8" width="16" height="12" rx="4" fill="currentColor" fill-opacity="0.15"></rect>
            <circle class="assistant-mascot-eye" cx="9" cy="13" r="1.5" fill="currentColor"></circle>
            <circle class="assistant-mascot-eye" cx="15" cy="13" r="1.5" fill="currentColor"></circle>
            <path d="M10 17C10 17 11 18 12 18C13 18 14 17 14 17" stroke="currentColor" stroke-linecap="round"></path>
            <path d="M12 8V4M12 4L9 2M12 4L15 2" stroke="currentColor" stroke-width="2"></path>
          </svg>
        </span>
      `;
      bubble = container.querySelector("#assistant-motivation-text");
      if (bubble) bubble.textContent = messages[0] || '';
      mascotSvg = container.querySelector(".assistant-mascot");
    } else {
      bubble.style.opacity = "1";
      if (mascotWrapper) {
        mascotWrapper.style.display = showMascot ? 'inline-flex' : 'none';
      }
    }

    if (bubble) {
      bubble.style.setProperty("background", palette.bg, "important");
      bubble.style.setProperty("border-color", palette.border, "important");
      bubble.style.setProperty("color", palette.text, "important");
      if (palette.shadow) bubble.style.setProperty("box-shadow", palette.shadow, "important");
      else bubble.style.setProperty("box-shadow", "0 4px 15px rgba(0, 0, 0, 0.06)", "important");
    }

    if (mascotSvg) {
      mascotSvg.style.setProperty("color", palette.mascot, "important");
    }

    const rotate = () => {
      const textEl = container.querySelector("#assistant-motivation-text");
      if (!textEl) return;
      const currentMsgs = getActiveMotivationList();
      if (currentMsgs.length === 0) {
        container.style.display = "none";
        return;
      }

      textEl.style.opacity = "0";
      setTimeout(() => {
        const mode = motiConfig?.displayMode || 'sequential';
        if (mode === 'random') {
          currentMotivationIdx = Math.floor(Math.random() * currentMsgs.length);
        } else {
          currentMotivationIdx = (currentMotivationIdx + 1) % currentMsgs.length;
        }
        if (!currentMsgs[currentMotivationIdx]) currentMotivationIdx = 0;
        textEl.textContent = currentMsgs[currentMotivationIdx];
        textEl.style.opacity = "1";
      }, 500);
    };

    if (!container.dataset.initialized || container.dataset.intervalMs !== String(intervalMs)) {
      container.dataset.initialized = "true";
      container.dataset.intervalMs = String(intervalMs);
      if (motivationInterval) clearInterval(motivationInterval);
      motivationInterval = setInterval(rotate, intervalMs);
    }
  }

  // Lắng nghe thay đổi storage từ chrome.storage.local để cập nhật ngay lập tức
  try {
    chrome.storage.onChanged.addListener((changes, namespace) => {
      if (namespace === 'local' && changes.remoteConfig && changes.remoteConfig.newValue) {
        updateCachedConfig(changes.remoteConfig.newValue);
        injectGlobalMotivationMascot();
      }
    });
  } catch (e) {}

  // Xóa hàm inject cũ trong toolbar
  // ...

  function isCritical(analysis) {
    return (analysis.forbidden?.length > 0 || analysis.brands?.length > 0 || analysis.platforms?.length > 0);
  }

  function updateToolbarStatus(analysis, text) {
    const statusPill = document.getElementById("assistant-toolbar-status");
    if (!statusPill) return;

    // 1. Hide if empty text
    if (!text || text.trim().length === 0) {
      statusPill.classList.remove("pulse", "pulse-green", "minor", "perfect", "critical");
      statusPill.style.display = "none";
      statusPill.innerHTML = "";
      return;
    }

    statusPill.classList.remove("pulse", "pulse-green", "minor", "perfect", "critical");
    statusPill.style.display = "inline-flex";

    const alertIco = `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>`;
    const warnIco = `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path><line x1="12" y1="9" x2="12" y2="13"></line><line x1="12" y1="17" x2="12.01" y2="17"></line></svg>`;
    const okIco = `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>`;

    const forbiddenCount = analysis.forbidden?.length || 0;
    const brandCount = analysis.brands?.length || 0;
    const platformCount = analysis.platforms?.length || 0;
    const totalCrit = forbiddenCount + brandCount + platformCount;

    // 2. Critical Errors — show exact offending word directly on pill (no hover required)
    if (totalCrit > 0) {
      statusPill.classList.add("critical");
      if (totalCrit === 1) {
        let label = "";
        let word = "";
        if (forbiddenCount > 0) {
          label = "Từ cấm";
          word = analysis.forbidden[0]?.word || analysis.forbidden[0] || "";
        } else if (brandCount > 0) {
          label = "Sai Brand";
          word = analysis.brands[0]?.word || analysis.brands[0] || "";
        } else {
          label = "Sai sàn";
          word = analysis.platforms[0]?.word || analysis.platforms[0] || "";
        }
        const shortWord = String(word).length > 18 ? String(word).slice(0, 17) + "…" : String(word);
        statusPill.innerHTML = `${alertIco}<span>${label}${shortWord ? ` · <strong>${escapeHtml(shortWord)}</strong>` : ""}</span>`;
      } else {
        const cats = [];
        if (forbiddenCount > 0) cats.push("Từ cấm");
        if (brandCount > 0) cats.push("Sai Brand");
        if (platformCount > 0) cats.push("Sai sàn");
        statusPill.innerHTML = `${alertIco}<span>${totalCrit} lỗi · ${cats.join(", ")}</span>`;
      }
      return;
    }

    // 3. Minor Warnings
    const hasWarnings = (analysis.grammar || []).some(g => g && g.msg && !g.msg.startsWith("Đã sửa") && !g.msg.startsWith("Đã thêm"));
    const cleanSuggested = (analysis.suggestedText || "").replace(/[.,!?\s]/g, "");
    const cleanCurrent = (text || "").replace(/[.,!?\s]/g, "");
    const isActuallyDifferent = cleanSuggested !== cleanCurrent;

    if (hasWarnings || analysis.typos?.length > 0 || isActuallyDifferent) {
      statusPill.classList.add("minor");
      statusPill.innerHTML = `${warnIco}<span>Kiểm tra lại</span>`;
    } else {
      // 4. Clean / Valid
      statusPill.classList.add("perfect");
      statusPill.innerHTML = `${okIco}<span>Hợp lệ</span>`;
    }
  }


  let cachedMacrosList = null;
  let cachedBrandContext = null;

  try {
    chrome.runtime.onMessage.addListener((message) => {
      if (message && message.action === "clearMacroCache") {
        cachedMacrosList = null;
        cachedBrandContext = null;
        console.log("[Assistant] Macro cache cleared via Popup sync.");
      }
    });
  } catch (e) {}

  let spotlightCurrentMacros = [];
  let spotlightSelectedIdx = 0;

  function closeMacroSearchOverlay() {
    if (macroSearchOverlay) macroSearchOverlay.style.display = "none";
    if (macroFullPreview) macroFullPreview.style.display = "none";
  }

  function selectAndInsertMacro(m, plainText) {
    if (!m) return;
    insertMacroToActiveElement(plainText);
    closeMacroSearchOverlay();

    // Increment usage count
    m.useCount = (m.useCount || 0) + 1;
    chrome.storage.sync.get(['macroAuthToken'], (stData) => {
      if (stData.macroAuthToken && m._id) {
        fetch(`${MACRO_API_BASE_URL}/macros/${m._id}/increment-usage`, {
          method: 'PUT',
          headers: { 'Authorization': `Bearer ${stData.macroAuthToken}` }
        }).catch(() => {});
      }
    });
  }

  function updateSpotlightPreview(idx) {
    if (!macroSearchOverlay) return;
    const previewWrap = macroSearchOverlay.querySelector("#macro-spotlight-preview");
    const items = macroSearchOverlay.querySelectorAll(".macro-search-item");
    if (!previewWrap) return;

    if (!spotlightCurrentMacros.length || idx < 0 || idx >= spotlightCurrentMacros.length) {
      previewWrap.innerHTML = `
        <div class="macro-preview-empty">
          <span>Chọn một mẫu bên trái để xem nội dung đầy đủ</span>
        </div>
      `;
      return;
    }

    spotlightSelectedIdx = idx;
    items.forEach((el, i) => el.classList.toggle("is-selected", i === idx));

    const entry = spotlightCurrentMacros[idx];
    const m = entry.macro;
    const categoryName = (m.category && m.category.name) ? m.category.name : (m.category || "Chưa phân loại");
    const useCount = Number(m.useCount || 0).toLocaleString('vi-VN');

    previewWrap.innerHTML = `
      <div class="macro-preview-head">
        <div class="macro-preview-meta">
          <span class="macro-preview-cat">${escapeHtml(categoryName)}</span>
          <span class="macro-preview-uses">${useCount} lượt dùng</span>
        </div>
        <h4 class="macro-preview-title">${escapeHtml(m.title)}</h4>
      </div>
      <div class="macro-preview-body">
        <div class="m-content">${entry.richHtml}</div>
      </div>
      <div class="macro-preview-footer">
        <div class="macro-hotkey-bar">
          <span><kbd>↑</kbd><kbd>↓</kbd> Chọn</span>
          <span><kbd>Enter</kbd> Chèn</span>
          <span><kbd>Esc</kbd> Đóng</span>
        </div>
        <button type="button" class="macro-insert-btn" id="macro-preview-insert-btn">Chèn vào chat</button>
      </div>
    `;

    const insertBtn = previewWrap.querySelector("#macro-preview-insert-btn");
    if (insertBtn) {
      insertBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        selectAndInsertMacro(m, entry.plainText);
      });
    }
  }

  function makeMacroResizable(overlayEl, handleEl) {
    if (!overlayEl || !handleEl) return;
    handleEl.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const startX = e.clientX;
      const startY = e.clientY;
      const startW = overlayEl.offsetWidth;
      const startH = overlayEl.offsetHeight;

      const onMove = (ev) => {
        const maxW = Math.min(980, window.innerWidth - 24);
        const maxH = Math.min(740, window.innerHeight - 24);
        const nextW = Math.max(540, Math.min(maxW, startW + (ev.clientX - startX)));
        const nextH = Math.max(340, Math.min(maxH, startH + (ev.clientY - startY)));
        overlayEl.style.width = `${nextW}px`;
        overlayEl.style.height = `${nextH}px`;
      };

      const onUp = () => {
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
        const savedSize = { width: overlayEl.style.width, height: overlayEl.style.height };
        userSavedMacroSize = savedSize;
        chrome.storage.sync.set({ macroPanelSize: savedSize });
      };

      document.addEventListener("mousemove", onMove);
      document.addEventListener("mouseup", onUp);
    });
  }

  function openMacroSearchOverlay(triggerEl) {
    cachedMacrosList = null; // Force fresh fetch on open to reflect new channel mappings instantly
    cachedBrandContext = null;

    if (!macroSearchOverlay) {
      macroSearchOverlay = document.createElement("div");
      macroSearchOverlay.id = "assistant-macro-overlay";
      macroSearchOverlay.innerHTML = `
        <div class="macro-spotlight-shell">
          <div class="macro-spotlight-header" title="Kéo để di chuyển • Nhấp đúp để đặt lại kích thước">
            <svg class="macro-search-ico" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="11" cy="11" r="8"></circle>
              <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
            </svg>
            <input type="text" id="macro-search-input" placeholder="Tìm mẫu câu nhanh..." autocomplete="off" />
            <span id="macro-search-count" class="macro-search-count"></span>
            <button type="button" id="macro-spotlight-close" class="macro-spotlight-close" title="Đóng (Esc)" aria-label="Đóng">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <line x1="18" y1="6" x2="6" y2="18"></line>
                <line x1="6" y1="6" x2="18" y2="18"></line>
              </svg>
            </button>
          </div>
          <div class="macro-spotlight-body">
            <div class="macro-spotlight-list-col">
              <div id="macro-search-results"></div>
            </div>
            <div id="macro-spotlight-preview" class="macro-spotlight-preview-col"></div>
          </div>
          <div class="macro-resize-handle" title="Kéo để thay đổi kích thước"></div>
        </div>
      `;
      document.body.appendChild(macroSearchOverlay);
      makeDraggable(macroSearchOverlay, ".macro-spotlight-header", 'macroPanelPos');
      makeMacroResizable(macroSearchOverlay, macroSearchOverlay.querySelector(".macro-resize-handle"));

      // Nhấp đúp thanh tiêu đề để khôi phục vị trí & kích thước mặc định (bên phải, không che tin nhắn khách)
      const headerEl = macroSearchOverlay.querySelector(".macro-spotlight-header");
      headerEl?.addEventListener("dblclick", (e) => {
        if (e.target.tagName === "INPUT" || e.target.closest("button")) return;
        const defW = Math.min(640, window.innerWidth - 24);
        const defH = Math.min(440, window.innerHeight - 24);
        const defLeft = Math.max(12, window.innerWidth - defW - 16);
        const defTop = Math.max(108, Math.min(window.innerHeight - defH - 120, 175));
        macroSearchOverlay.style.width = `${defW}px`;
        macroSearchOverlay.style.height = `${defH}px`;
        macroSearchOverlay.style.left = `${defLeft}px`;
        macroSearchOverlay.style.top = `${defTop}px`;
        userSavedMacroSize = null;
        userSavedMacroPosition = null;
        chrome.storage.sync.remove(['macroPanelSize', 'macroPanelPos']);
      });

      const closeBtn = macroSearchOverlay.querySelector("#macro-spotlight-close");
      closeBtn?.addEventListener("click", (e) => {
        e.stopPropagation();
        closeMacroSearchOverlay();
      });

      const input = macroSearchOverlay.querySelector("#macro-search-input");
      input.addEventListener("input", (e) => {
        renderLiveSearchResults(e.target.value);
      });

      // Keyboard navigation: ArrowUp / ArrowDown / Enter / Esc
      input.addEventListener("keydown", (e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          closeMacroSearchOverlay();
          return;
        }
        if (e.key === "ArrowDown") {
          e.preventDefault();
          if (spotlightCurrentMacros.length > 0) {
            const next = (spotlightSelectedIdx + 1) % spotlightCurrentMacros.length;
            updateSpotlightPreview(next);
            const activeRow = macroSearchOverlay.querySelectorAll(".macro-search-item")[next];
            activeRow?.scrollIntoView({ block: "nearest" });
          }
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          if (spotlightCurrentMacros.length > 0) {
            const prev = (spotlightSelectedIdx - 1 + spotlightCurrentMacros.length) % spotlightCurrentMacros.length;
            updateSpotlightPreview(prev);
            const activeRow = macroSearchOverlay.querySelectorAll(".macro-search-item")[prev];
            activeRow?.scrollIntoView({ block: "nearest" });
          }
          return;
        }
        if (e.key === "Enter") {
          e.preventDefault();
          e.stopPropagation();
          const entry = spotlightCurrentMacros[spotlightSelectedIdx];
          if (entry) selectAndInsertMacro(entry.macro, entry.plainText);
        }
      });

      // Prevent closing when clicking inside
      macroSearchOverlay.addEventListener("mousedown", (e) => e.stopPropagation());

      // Close when clicking outside
      document.addEventListener("mousedown", (e) => {
        if (macroSearchOverlay && macroSearchOverlay.style.display === "block") {
          if (!macroSearchOverlay.contains(e.target)) {
            closeMacroSearchOverlay();
          }
        }
      });
    }

    const rect = triggerEl && triggerEl.getBoundingClientRect
      ? triggerEl.getBoundingClientRect()
      : { left: window.innerWidth / 2 - 340, top: window.innerHeight / 2 - 220, bottom: window.innerHeight / 2 };
    macroSearchOverlay.style.display = "block";

    // Apply saved size (mặc định 640x440 gọn gàng)
    const desiredW = userSavedMacroSize?.width ? parseInt(userSavedMacroSize.width, 10) : 640;
    const desiredH = userSavedMacroSize?.height ? parseInt(userSavedMacroSize.height, 10) : 440;
    const clampedW = Math.max(520, Math.min(desiredW || 640, window.innerWidth - 24));
    const clampedH = Math.max(340, Math.min(desiredH || 440, window.innerHeight - 24));
    macroSearchOverlay.style.width = `${clampedW}px`;
    macroSearchOverlay.style.height = `${clampedH}px`;

    // Mặc định neo sang bên phải màn hình để KHÔNG che tin nhắn khách hàng ở giữa/trái
    let left, top;
    if (userSavedMacroPosition) {
      left = parseInt(userSavedMacroPosition.left, 10) || 20;
      top = parseInt(userSavedMacroPosition.top, 10) || 20;
    } else {
      left = window.innerWidth - clampedW - 16;
      top = Math.max(108, Math.min(window.innerHeight - clampedH - 120, 175));
    }
    left = Math.max(12, Math.min(left, window.innerWidth - clampedW - 12));
    top = Math.max(12, Math.min(top, window.innerHeight - clampedH - 12));
    macroSearchOverlay.style.left = `${left}px`;
    macroSearchOverlay.style.top = `${top}px`;

    const input = macroSearchOverlay.querySelector("#macro-search-input");
    input.value = "";
    input.focus();
    fetchAndInitLiveSearch(""); // Initial load
  }

  function isPlatformValidForContext(macro, context) {
    if (!macro) return false;
    const mkt = (context && context.currentMarketplace) ? context.currentMarketplace.toLowerCase() : '';
    if (!mkt || mkt === 'general') return true;

    // 1. Kiểm tra tag sàn nếu được cấu hình thủ công trong macro
    if (macro.platformTags) {
      const tags = macro.platformTags;
      const hasRestriction = tags.shopee || tags.lazada || tags.tiktok;
      if (hasRestriction) {
        if (mkt.includes('shopee') && !tags.shopee) return false;
        if (mkt.includes('lazada') && !tags.lazada) return false;
        if (mkt.includes('tiktok') && !tags.tiktok) return false;
      }
    }

    // 2. Tự động kiểm tra tiêu đề và nội dung macro: Nếu chứa tên sàn KHÁC sàn đang chat -> ẨN để tránh gửi nhầm sàn
    const title = (macro.title || '').toLowerCase();
    let contentText = "";
    if (typeof macro.content === 'string') {
      contentText = macro.content.toLowerCase();
    } else if (macro.content) {
      try { contentText = JSON.stringify(macro.content).toLowerCase(); } catch (e) {}
    }
    const fullText = `${title} ${contentText}`;

    const platforms = [
      { key: 'shopee', words: ['shopee', 'shoppee', 'spe'] },
      { key: 'tiktok', words: ['tiktok', 'tik tok', 'tts', 'tik-tok'] },
      { key: 'lazada', words: ['lazada', 'lzd'] },
      { key: 'tiki', words: ['tiki'] }
    ];

    const currentPlatObj = platforms.find(p => mkt.includes(p.key));
    if (currentPlatObj) {
      for (const p of platforms) {
        if (p.key === currentPlatObj.key) continue;
        const hasOtherPlatform = p.words.some(w => {
          const rx = new RegExp(`(^|[^\\p{L}\\p{N}])${w}(?=$|[^\\p{L}\\p{N}])`, 'iu');
          return rx.test(fullText);
        });
        if (hasOtherPlatform) {
          // Macro chứa từ khóa sàn khác -> Ẩn để tránh nhầm sàn
          return false;
        }
      }
    }

    return true;
  }

  async function fetchAndInitLiveSearch(initialQuery = "") {
    const resultsDiv = macroSearchOverlay.querySelector("#macro-search-results");
    const context = getCurrentContext();

    if (!cachedMacrosList) {
      resultsDiv.innerHTML = '<div class="macro-loading">Đang tải...</div>';
      chrome.storage.sync.get(['macroAuthToken', 'starredMacroIds'], async (data) => {
        if (!data.macroAuthToken) {
          resultsDiv.innerHTML = '<div class="macro-error">Vui lòng đăng nhập hệ thống Macro qua Popup extension.</div>';
          return;
        }

        const starredArray = Array.isArray(data.starredMacroIds) ? data.starredMacroIds : [];
        const localStarredSet = new Set(starredArray);

        try {
          const response = await fetch(`${MACRO_API_BASE_URL}/macros/search`, {
            headers: { 'Authorization': `Bearer ${data.macroAuthToken}` }
          });

          if (response.status === 401) {
            chrome.storage.sync.remove(['macroAuthToken']);
            resultsDiv.innerHTML = '<div class="macro-error" style="background: #fff1f2; color: #be123c; padding: 12px; border-radius: 8px; border: 1px solid #fecaca;">Phiên đăng nhập Macro hết hạn. Vui lòng mở Popup extension và đăng nhập lại để tiếp tục.</div>';
            return;
          }

          const macros = await response.json();
          macros.forEach(m => {
            const mIdStr = m._id ? m._id.toString() : '';
            if (m.isStarred) {
              localStarredSet.add(mIdStr);
            } else if (localStarredSet.has(mIdStr)) {
              m.isStarred = true;
            }
          });
          chrome.storage.sync.set({ starredMacroIds: Array.from(localStarredSet) });

          cachedMacrosList = macros;
          renderLiveSearchResults(initialQuery);
        } catch (err) {
          resultsDiv.innerHTML = '<div class="macro-error">Lỗi kết nối hệ thống Macro.</div>';
        }
      });
    } else {
      renderLiveSearchResults(initialQuery);
    }
  }

  function renderLiveSearchResults(q) {
    if (!macroSearchOverlay) return;
    const resultsDiv = macroSearchOverlay.querySelector("#macro-search-results");
    if (!resultsDiv || !cachedMacrosList) return;

    const context = getCurrentContext();
    const removeAccents = (str) => {
      if (!str) return "";
      return str
        .toString()
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/đ/g, "d")
        .replace(/Đ/g, "d");
    };

    const qLower = (q || "").toLowerCase().trim();
    const qNorm = removeAccents(qLower);

    // SORT: When searching (qNorm not empty), Starred macros FIRST -> Title match -> A-Z alphabetical
    const sortedMacros = [...cachedMacrosList];
    sortedMacros.sort((a, b) => {
      const aTitle = (a.title || "").toLowerCase();
      const bTitle = (b.title || "").toLowerCase();

      if (qNorm) {
        const aStarred = Boolean(a.isStarred);
        const bStarred = Boolean(b.isStarred);
        if (aStarred && !bStarred) return -1;
        if (!aStarred && bStarred) return 1;

        const aInTitle = removeAccents(aTitle).includes(qNorm);
        const bInTitle = removeAccents(bTitle).includes(qNorm);
        if (aInTitle && !bInTitle) return -1;
        if (!aInTitle && bInTitle) return 1;
      }

      return aTitle.localeCompare(bTitle, 'vi');
    });

    // Client-side Live Filtering: Match Platform & Category permissions, then Keyword
    const filteredMacros = sortedMacros.filter(m => {
      if (!isPlatformValidForContext(m, context)) return false;

      const categoryObj = m.category || {};
      const catId = categoryObj._id || m.category;
      const catName = categoryObj.name || (typeof m.category === 'string' ? m.category : "");
      const curBrandClean = superClean(context.currentBrand);

      if (categoryObj || catName) {
        const isAllowed = isCategoryAllowedForBrand(categoryObj, curBrandClean, catName, context);
        if (!isAllowed) return false;
      }

      if (qNorm) {
        const titleNorm = removeAccents(m.title);
        const plainTextNorm = removeAccents(extractTextFromContent(m.content));

        let categoryStr = "";
        if (m.category) {
          if (typeof m.category === "object") {
            categoryStr = m.category.name || "";
            if (m.category.parent) {
              const parentName = typeof m.category.parent === "object" ? m.category.parent.name : m.category.parent;
              if (parentName) categoryStr += " " + parentName;
            }
          } else {
            categoryStr = m.category;
          }
        }
        const categoryNorm = removeAccents(categoryStr);

        const matchesTitle = titleNorm.includes(qNorm);
        const matchesContent = plainTextNorm.includes(qNorm);
        const matchesCategory = categoryNorm.includes(qNorm);

        if (!matchesTitle && !matchesContent && !matchesCategory) return false;
      }
      return true;
    });

    resultsDiv.innerHTML = "";

    if (filteredMacros.length === 0) {
      const suffix = (cachedMacrosList.length > 0) ? " (Đã ẩn các mẫu không khớp từ khóa hoặc sai sàn)" : "";
      resultsDiv.innerHTML = `<div class="macro-empty">Hông thấy macro nào...${suffix}</div>`;
      return;
    }

    const highlightSearchKeyword = (text, keyword) => {
      if (!text) return "";
      if (!keyword || !keyword.trim()) return escapeHtml(text);

      const textNorm = removeAccents(text);
      const kwNorm = removeAccents(keyword);
      const index = textNorm.indexOf(kwNorm);

      if (index === -1) return escapeHtml(text);

      const matchLen = keyword.trim().length;
      const before = escapeHtml(text.substring(0, index));
      const match = escapeHtml(text.substring(index, index + matchLen));
      const after = escapeHtml(text.substring(index + matchLen));

      return `${before}<mark style="background: #fef08a; color: #854d0e; font-weight: 700; padding: 1px 3px; border-radius: 3px;">${match}</mark>${after}`;
    };

    const getSnippetWithContext = (fullText, keyword, maxLength = 80) => {
      if (!fullText) return "";
      if (!keyword || !keyword.trim()) return fullText.substring(0, maxLength) + (fullText.length > maxLength ? "..." : "");

      const kwNorm = removeAccents(keyword);
      const textNorm = removeAccents(fullText);
      const index = textNorm.indexOf(kwNorm);

      if (index === -1) {
        return fullText.substring(0, maxLength) + (fullText.length > maxLength ? "..." : "");
      }

      const start = Math.max(0, index - 15);
      const end = Math.min(fullText.length, start + maxLength);
      let snippet = fullText.substring(start, end);

      if (start > 0) snippet = "..." + snippet;
      if (end < fullText.length) snippet = snippet + "...";

      return snippet;
    };

    const MAX_DISPLAY = 20;
    const displayMacros = filteredMacros.slice(0, MAX_DISPLAY);

    spotlightCurrentMacros = [];
    const countBadge = macroSearchOverlay.querySelector("#macro-search-count");
    if (countBadge) {
      countBadge.textContent = filteredMacros.length > 0 ? `${filteredMacros.length} mẫu` : "";
    }

    const starOutlineSvg = `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon></svg>`;
    const starFilledSvg = `<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon></svg>`;

    displayMacros.forEach((m, idx) => {
      const plainText = extractTextFromContent(m.content);
      const richHtml = renderMacroAsHtml(m.content);
      spotlightCurrentMacros.push({ macro: m, plainText, richHtml });

      const div = document.createElement("div");
      div.className = "macro-search-item";

      const categoryName = (m.category && m.category.name) ? m.category.name : (m.category || "Chưa phân loại");
      const titleHighlighted = highlightSearchKeyword(m.title, q);
      const snippetText = getSnippetWithContext(plainText, q, 72);
      const snippetHighlighted = highlightSearchKeyword(snippetText, q);
      const useCount = Number(m.useCount || 0).toLocaleString('vi-VN');

      const uTime = m.updatedAt ? new Date(m.updatedAt).getTime() : 0;
      const cTime = m.createdAt ? new Date(m.createdAt).getTime() : 0;
      const latestTime = Math.max(isNaN(uTime) ? 0 : uTime, isNaN(cTime) ? 0 : cTime);
      const isNew = latestTime > 0 && (Date.now() - latestTime >= -86400000) && (Date.now() - latestTime <= 7 * 24 * 60 * 60 * 1000);
      const newTagHtml = isNew ? `<span class="macro-new-label" title="Cập nhật trong 7 ngày gần đây">Mới</span>` : '';

      div.innerHTML = `
        <div class="macro-item-top">
          <span class="macro-item-cat">${escapeHtml(categoryName)}</span>
          <div class="macro-item-right">
            <span class="macro-item-uses" title="Số lượt đã dùng">${useCount}</span>
            <button class="macro-star-btn ${m.isStarred ? 'starred' : ''}" title="${m.isStarred ? 'Bỏ yêu thích' : 'Ghim yêu thích'}" type="button">
              ${m.isStarred ? starFilledSvg : starOutlineSvg}
            </button>
          </div>
        </div>
        <div class="macro-item-title">${titleHighlighted}${newTagHtml}</div>
        <p class="macro-item-snippet">${snippetHighlighted}</p>
      `;

      const starBtn = div.querySelector('.macro-star-btn');
      if (starBtn) {
        starBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          e.preventDefault();
          starBtn.blur();
          const mIdStr = m._id ? m._id.toString() : '';
          m.isStarred = !m.isStarred;
          starBtn.innerHTML = m.isStarred ? starFilledSvg : starOutlineSvg;
          starBtn.title = m.isStarred ? 'Bỏ yêu thích' : 'Ghim yêu thích';
          starBtn.classList.toggle('starred', m.isStarred);

          chrome.storage.sync.get(['macroAuthToken', 'starredMacroIds'], async (stData) => {
            const set = new Set(Array.isArray(stData.starredMacroIds) ? stData.starredMacroIds : []);
            if (m.isStarred) set.add(mIdStr);
            else set.delete(mIdStr);
            chrome.storage.sync.set({ starredMacroIds: Array.from(set) });

            try {
              await fetch(`${MACRO_API_BASE_URL}/users/favorites/toggle`, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  'Authorization': `Bearer ${stData.macroAuthToken}`
                },
                body: JSON.stringify({ macroId: m._id })
              });
            } catch (err) {
              console.error('Lỗi khi đồng bộ mẫu yêu thích lên server:', err);
            }

            const curInput = macroSearchOverlay.querySelector("#macro-search-input");
            renderLiveSearchResults(curInput ? curInput.value : "");
          });
        });
      }

      div.addEventListener("mouseenter", () => {
        updateSpotlightPreview(idx);
      });

      div.addEventListener("click", () => {
        selectAndInsertMacro(m, plainText);
      });
      resultsDiv.appendChild(div);
    });

    updateSpotlightPreview(spotlightCurrentMacros.length > 0 ? 0 : -1);

    if (filteredMacros.length > MAX_DISPLAY) {
      const footerInfo = document.createElement("div");
      footerInfo.className = "macro-list-more-hint";
      footerInfo.textContent = `Hiển thị ${MAX_DISPLAY} / ${filteredMacros.length} mẫu — nhập thêm từ khóa để lọc`;
      resultsDiv.appendChild(footerInfo);
    }
  }

  function insertMacroToActiveElement(text) {
    // Apply pronoun translation if preference exists for this session
    const ctx = getCurrentContext();
    const sessionKey = `${ctx.currentBrand}-${ctx.currentMarketplace}-${ctx.customerId}`;
    const pref = sessionPronounPrefs[sessionKey];
    if (pref && pref !== "anh/chị") {
      text = translatePronouns(text, pref);
    }

    // 1. Tìm ô chat đang active
    findActiveTextarea();

    if (!currentActiveTextarea) {
      console.warn("[Assistant] Không tìm thấy ô chat để chèn macro.");
      return;
    }

    if (currentActiveTextarea.isContentEditable) {
      currentActiveTextarea.focus();
      // Xóa selection cũ để chèn vào vị trí cuối hoặc vị trí con trỏ
      const selection = window.getSelection();
      if (selection.rangeCount > 0) {
        document.execCommand('insertText', false, text);
      } else {
        currentActiveTextarea.innerText += text;
      }
    } else {
      const start = currentActiveTextarea.selectionStart;
      const end = currentActiveTextarea.selectionEnd;
      const val = currentActiveTextarea.value;
      currentActiveTextarea.value = val.substring(0, start) + text + val.substring(end);
      currentActiveTextarea.selectionStart = currentActiveTextarea.selectionEnd = start + text.length;
      currentActiveTextarea.dispatchEvent(new Event('input', { bubbles: true }));
      currentActiveTextarea.focus();
    }
  }


  /* ---------- QUICK MACRO FILTERING ALGORITHM ---------- */

  /**
   * Platform-only filter for Quick Macro search.
   * Brand filtering is now handled server-side via the API.
   * This only checks if a macro mentions a different platform than the current one.
   */
  function isPlatformValidForContext(macro, context) {
    if (!macro || !context) return true;

    const title = (macro.title || "").toLowerCase();
    const plainText = extractTextFromContent(macro.content).toLowerCase();
    const curMarket = (context.currentMarketplace || "general").toLowerCase();

    if (curMarket === "general") return true;

    const platforms = ['shopee', 'lazada', 'tiktok', 'tiki'];
    const otherPlatforms = platforms.filter(p => p !== curMarket);

    for (const p of otherPlatforms) {
      const regex = new RegExp(`(^|[^\\p{L}])${p}(?=[^\\p{L}]|$)`, 'iu');
      if (regex.test(title) || regex.test(plainText)) {
        // Only block if it does NOT also mention the current marketplace
        const curMarketRegex = new RegExp(`(^|[^\\p{L}])${curMarket}(?=[^\\p{L}]|$)`, 'iu');
        if (!curMarketRegex.test(title) && !curMarketRegex.test(plainText)) return false;
      }
    }
    return true;
  }

  function isMacroValidForContext(macro, context) {
    if (!macro || !context) return true;

    const title = (macro.title || "").toLowerCase();
    const plainText = extractTextFromContent(macro.content).toLowerCase();
    const curMarket = (context.currentMarketplace || "general").toLowerCase();
    const curBrand = (context.currentBrand || "general").toLowerCase();

    // 1. Platform Filtering Logic (Strict)
    const platforms = ['shopee', 'lazada', 'tiktok', 'tiki'];
    const otherPlatforms = platforms.filter(p => p !== curMarket);

    for (const p of otherPlatforms) {
      const regex = new RegExp(`(^|[^\\p{L}])${p}(?=[^\\p{L}]|$)`, 'iu');
      if (regex.test(title) || regex.test(plainText)) {
        // Only allow if it ALSO explicitly mentions current marketplace
        const curMarketRegex = new RegExp(`(^|[^\\p{L}])${curMarket}(?=[^\\p{L}]|$)`, 'iu');
        if (!curMarketRegex.test(title) && !curMarketRegex.test(plainText)) return false;
      }
    }

    // 2. Brand & Category Hierarchy Filtering (The Rule)
    let curBrandClean = superClean(curBrand);
    if (curBrandClean !== "general") {
      for (const b of compiledData.allBrandsSet) {
        if (areBrandsRelated(b, curBrand, cachedConfig?.brandGroups)) {
          curBrandClean = b;
          break;
        }
      }
    }

    const categoryObj = macro.category || {};
    const catId = categoryObj._id || macro.category;
    const catName = categoryObj.name || (typeof macro.category === 'string' ? macro.category : "");

    // 1. Cho phép hiển thị nếu Macro KHÔNG có category (coi như dùng chung)
    if (!catId && !catName) return true;

    const isGeneral = isCategoryAllowedForBrand(catId, "general", catName);
    const isTargetBrand = isCategoryAllowedForBrand(catId, curBrandClean, catName);

    // Bắt buộc dùng Danh Sách Trắng (Whitelist) để ngăn các brand không xác định (như Adidas) bị lọt vào
    // Yêu cầu Category dùng chung PHẢI có chữ "Chung", "General" hoặc "Tất cả"
    return isGeneral || isTargetBrand;
  }

  function stripHtml(html) {
    if (!html) return "";
    // 1. Chuyển đổi các thẻ block thành dấu xuống dòng
    // 2. Chuyển đổi tất cả các thẻ còn lại thành khoảng trắng (để tránh dính chữ)
    const text = html
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/p>|<\/div>|<\/h[1-6]>|<\/li>|<\/tr>|<\/blockquote>/gi, '\n')
      .replace(/<[^>]*>?/gm, ' ')
      .replace(/&nbsp;/g, ' ');

    // 3. Làm sạch và nối lại bằng dấu xuống dòng cho đoạn văn
    return text
      .split('\n')
      .map(line => line.trim().replace(/ {2,}/g, ' '))
      .join('\n');
  }

  function renderMacroAsHtml(content) {
    if (!content) return "";
    let obj = content;
    if (typeof content === 'string' && (content.startsWith('{') || content.startsWith('['))) {
      try { obj = JSON.parse(content); } catch (e) { obj = content; }
    }
    if (typeof obj === 'string') {
      // Escape all HTML to prevent stored XSS, then convert newlines to breaks
      return escapeHtml(stripHtml(obj)).replace(/\n/g, '<br/>');
    }

    const isSafeCssColor = (val) => typeof val === 'string' && /^#([0-9a-fA-F]{3,8})$|^rgba?\(\s*\d+\s*,\s*\d+\s*,\s*\d+(\s*,\s*[\d.]+\s*)?\)$|^[a-zA-Z]+$/.test(val.trim());

    const parseNode = (node) => {
      if (!node) return "";

      // Text node
      if (typeof node.text === 'string') {
        let text = escapeHtml(stripHtml(node.text));

        // Handle format (Lexical style)
        if (node.format) {
          if (node.format & 1) text = `<strong>${text}</strong>`; // Bold
          if (node.format & 2) text = `<em>${text}</em>`;   // Italic
          if (node.format & 8) text = `<u>${text}</u>`;   // Underline
        }

        // Handle style (colors/highlights) - strictly sanitize CSS
        if (node.style && typeof node.style === 'string') {
          const styles = node.style.split(';').filter(s => s.trim());
          const validStyles = styles.filter(s => {
            const lower = s.toLowerCase();
            return (lower.includes('color:') || lower.includes('background-color:')) &&
                   !/[<>"'()\\{}]/.test(s);
          });
          if (validStyles.length) {
            text = `<span style="${escapeHtml(validStyles.join(';'))}">${text}</span>`;
          }
        }

        // Slate style
        if (node.bold) text = `<strong>${text}</strong>`;
        if (node.italic) text = `<em>${text}</em>`;
        if (node.underline) text = `<u>${text}</u>`;
        if (node.color && isSafeCssColor(node.color)) {
          text = `<span style="color: ${escapeHtml(node.color)}">${text}</span>`;
        }
        if (node.backgroundColor && isSafeCssColor(node.backgroundColor)) {
          text = `<span style="background-color: ${escapeHtml(node.backgroundColor)}">${text}</span>`;
        }

        return text;
      }

      if (Array.isArray(node)) return node.map(parseNode).join("");

      if (node.children && Array.isArray(node.children)) {
        const inner = node.children.map(parseNode).join("");
        const type = node.type;

        switch (type) {
          case 'bulleted-list': case 'bullet': return `<ul style="margin: 4px 0; padding-left: 1.5em; list-style-type: disc; display: block;">${inner}</ul>`;
          case 'numbered-list': case 'number': return `<ol style="margin: 4px 0; padding-left: 1.5em; list-style-type: decimal; display: block;">${inner}</ol>`;
          case 'list-item': case 'listitem': return `<li style="display: list-item; margin-bottom: 2px;">${inner}</li>`;
          case 'h1': case 'h2': case 'h3': case 'heading':
            return `<div style="font-weight: 800; font-size: 1.1em; margin: 10px 0 4px 0; display: block; color: #0f172a;">${inner}</div>`;
          case 'quote':
            return `<blockquote style="border-left: 3px solid #e2e8f0; padding: 4px 12px; margin: 10px 0; color: #64748b; font-style: italic; display: block; background: #f8fafc;">${inner}</blockquote>`;
          case 'paragraph':
            // Use div with safe block display and controlled margin to restore structure
            return `<div style="display: block; margin-bottom: 8px; min-height: 1.2em;">${inner}</div>`;
          default:
            // Default to span for anything else to avoid line breaks inside blocks
            return `<span style="display: inline;">${inner}</span>`;
        }
      }

      if (node.root) return parseNode(node.root);
      if (node.type === 'linebreak') return "<br/>";
      return "";
    };

    try {
      return parseNode(obj);
    } catch (e) {
      return "(Lỗi hiển thị nội dung)";
    }
  }

  function extractTextFromContent(content) {
    if (!content) return "";
    let obj = content;
    if (typeof content === 'string' && (content.startsWith('{') || content.startsWith('['))) {
      try { obj = JSON.parse(content); } catch (e) { obj = content; }
    }

    if (typeof obj === 'string') return stripHtml(obj);

    try {
      const extract = (node) => {
        if (!node) return "";
        if (typeof node.text === 'string') return stripHtml(node.text);

        if (Array.isArray(node)) {
          return node.map(extract).join("");
        }

        if (node.children && Array.isArray(node.children)) {
          const childrenText = node.children.map(extract).join("");
          const blockTypes = ['paragraph', 'list-item', 'listitem', 'h1', 'h2', 'h3', 'quote', 'heading'];

          // Use double newline for paragraphs and single for list items
          if (node.type === 'paragraph' || node.type === 'heading' || node.type === 'h1' || node.type === 'h2' || node.type === 'h3') {
            return childrenText.trim() + "\n";
          }
          if (blockTypes.includes(node.type)) return childrenText + "\n";

          return childrenText;
        }

        if (node.root) return extract(node.root);
        if (node.type === 'linebreak' || node.type === 'tab') return "\n";
        return "";
      };

      return extract(obj).replace(/\n{2,}/g, '\n').trim() || "(Không có nội dung)";
    } catch (e) {
      return "(Không có nội dung)";
    }
  }

  // Global capture to block send click & submit
  document.addEventListener("pointerdown", onGlobalPointerDownCapture, true);
  document.addEventListener("mousedown", onGlobalMouseDownCapture, true);
  document.addEventListener("click", onGlobalClickCapture, true);
  document.addEventListener("submit", onFormSubmit, true);
  // Absolute block: capture Enter at window level (earliest phase, before Vue/React handlers)
  window.addEventListener("keydown", (e) => {
    const editable = resolveEditableTarget(e.target);
    if (editable) {
      if ((e.key === "Enter" && !e.shiftKey) || e.key === "Escape") {
        onTextareaKeyDown(e);
      }
    }
  }, true);

  // Chặn luôn keypress & keyup của phím Enter vừa bị block (phòng trường hợp trang dùng @keyup.enter để gửi tin)
  const blockFollowupEnterEvent = (e) => {
    if (e.key === "Enter" && !e.shiftKey && Date.now() - lastEnterBlockTimestamp < 800) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
    }
  };
  window.addEventListener("keypress", blockFollowupEnterEvent, true);
  window.addEventListener("keyup", blockFollowupEnterEvent, true);

  // Auto-hide when clicking outside
  document.addEventListener("mousedown", (e) => {
    if (suggestionPanel && suggestionPanel.style.display !== "none") {
      if (assistantOverlay && assistantOverlay.style.display !== "none") return;
      const isInsidePanel = suggestionPanel.contains(e.target);
      const isInsideTextarea = currentActiveTextarea && (currentActiveTextarea.contains(e.target) || e.target === currentActiveTextarea);

      if (!isInsidePanel && !isInsideTextarea) {
        hideUI();
      }
    }

    // Auto-hide Macro Overlay
    const macroOverlay = document.getElementById("assistant-macro-overlay");
    if (macroOverlay && macroOverlay.style.display !== "none") {
      if (!macroOverlay.contains(e.target)) {
        macroOverlay.style.display = "none";
      }
    }
  }, true);

  // Detect session/context change to auto-hide
  let lastContextKey = "";
  function checkContextChange() {
    const ctx = getCurrentContext();
    const key = `${ctx.currentBrand}-${ctx.currentMarketplace}`;
    if (lastContextKey && key !== lastContextKey) {
      if (suggestionPanel && suggestionPanel.style.display !== "none") {
        hideUI();
      }
    }
    lastContextKey = key;
  }
  setInterval(checkContextChange, 1000);



}

