/* لوحة تحكم كشري زمان — بدون أي build، بتكلم Supabase مباشرة.
   الملف ده بيغطي: تسجيل الدخول، المنيو (إضافة/تعديل/حذف/صورة/إتاحة)، الطلبات وحالتها. */
(function () {
  "use strict";

  var CFG = window.KZ_CONFIG || {};
  var LS = { sess: "kz_admin_session", url: "kz_sb_url", key: "kz_sb_key" };
  var BUCKET = CFG.BUCKET || "photos";

  var STATUS = {
    new: { label: "جديد", cls: "st--new", next: "preparing", nextLabel: "ابدأ التحضير" },
    preparing: { label: "قيد التحضير", cls: "st--preparing", next: "delivering", nextLabel: "خرج للتوصيل" },
    delivering: { label: "في الطريق", cls: "st--delivering", next: "done", nextLabel: "تم التسليم" },
    done: { label: "تم", cls: "st--done", next: null },
    cancelled: { label: "ملغي", cls: "st--cancelled", next: null }
  };
  var ORDER_FILTERS = [
    ["new", "جديد"], ["preparing", "قيد التحضير"], ["delivering", "في الطريق"],
    ["done", "تم"], ["cancelled", "ملغي"], ["all", "الكل"]
  ];

  var session = null;
  var state = {
    sections: [], items: [], orders: [],
    tab: "orders", sectionFilter: "all", orderFilter: "new", search: "", onlyOff: false,
    loading: false, pollTimer: null, editing: null, pendingPhoto: null, lastNew: 0
  };

  /* ---------- أدوات ---------- */
  var $ = function (s) { return document.querySelector(s); };
  var el = function (tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };
  function money(n) {
    if (n == null || n === "") return "—";
    var v = Number(n);
    return (Number.isInteger(v) ? String(v) : v.toFixed(2)) + " ج.م";
  }
  function when(iso) {
    var d = new Date(iso);
    var now = Date.now();
    var mins = Math.round((now - d.getTime()) / 60000);
    var rel = mins < 1 ? "دلوقتي" : mins < 60 ? "من " + mins + " دقيقة" :
      mins < 1440 ? "من " + Math.round(mins / 60) + " ساعة" : "من " + Math.round(mins / 1440) + " يوم";
    var t = d.toLocaleString("ar-EG", { hour: "2-digit", minute: "2-digit", day: "2-digit", month: "2-digit" });
    return rel + " · " + t;
  }
  function toast(msg, kind) {
    var t = el("div", "toast" + (kind ? " toast--" + kind : ""), msg);
    $("#toasts").appendChild(t);
    setTimeout(function () { t.remove(); }, kind === "err" ? 5200 : 2600);
  }
  function errText(e) {
    var m = String((e && e.message) || e);
    if (m === "no_session") return "الجلسة انتهت، سجّل دخول تاني";
    if (/Failed to fetch|NetworkError/i.test(m)) return "مش قادر أوصل للسيرفر — اتأكد من النت";
    return "حصلت مشكلة: " + m;
  }
  function base() { return (localStorage.getItem(LS.url) || CFG.SUPABASE_URL || "").replace(/\/+$/, ""); }
  function anonKey() { return localStorage.getItem(LS.key) || CFG.SUPABASE_ANON_KEY || ""; }
  function configured() { return !!(base() && anonKey()); }

  /* ---------- الجلسة ---------- */
  function saveSession(s) {
    session = s;
    try { localStorage.setItem(LS.sess, JSON.stringify(s)); } catch (e) {}
  }
  function loadSession() {
    try { session = JSON.parse(localStorage.getItem(LS.sess) || "null"); } catch (e) { session = null; }
    return session;
  }
  function clearSession() {
    session = null;
    try { localStorage.removeItem(LS.sess); } catch (e) {}
  }

  function token() {
    if (!session) return Promise.reject(new Error("no_session"));
    if (Date.now() < (session.expires_at || 0) - 60000) return Promise.resolve(session.access_token);
    if (!session.refresh_token) return Promise.reject(new Error("no_session"));
    return fetch(base() + "/auth/v1/token?grant_type=refresh_token", {
      method: "POST",
      headers: { apikey: anonKey(), "content-type": "application/json" },
      body: JSON.stringify({ refresh_token: session.refresh_token })
    }).then(function (r) {
      if (!r.ok) { clearSession(); throw new Error("no_session"); }
      return r.json();
    }).then(function (j) {
      saveSession({
        access_token: j.access_token, refresh_token: j.refresh_token,
        expires_at: Date.now() + (j.expires_in || 3600) * 1000, email: (j.user && j.user.email) || session.email
      });
      return session.access_token;
    });
  }

  function login(email, pass) {
    return fetch(base() + "/auth/v1/token?grant_type=password", {
      method: "POST",
      headers: { apikey: anonKey(), "content-type": "application/json" },
      body: JSON.stringify({ email: email, password: pass })
    }).then(function (r) {
      return r.json().then(function (j) {
        if (!r.ok) throw new Error(j.error_description || j.msg || "بيانات الدخول غلط");
        return j;
      });
    }).then(function (j) {
      saveSession({
        access_token: j.access_token, refresh_token: j.refresh_token,
        expires_at: Date.now() + (j.expires_in || 3600) * 1000, email: (j.user && j.user.email) || email
      });
    });
  }

  /* ---------- REST ---------- */
  function api(path, opts) {
    opts = opts || {};
    return token().then(function (tk) {
      var headers = {
        apikey: anonKey(),
        authorization: "Bearer " + tk,
        "content-type": "application/json"
      };
      if (opts.prefer) headers.prefer = opts.prefer;
      return fetch(base() + path, {
        method: opts.method || "GET",
        headers: headers,
        body: opts.body == null ? undefined : JSON.stringify(opts.body)
      }).then(function (r) {
        if (r.status === 401) { clearSession(); throw new Error("no_session"); }
        return r.text().then(function (txt) {
          var data = null;
          try { data = txt ? JSON.parse(txt) : null; } catch (e) {}
          if (!r.ok) {
            var msg = (data && (data.message || data.hint || data.error)) || ("HTTP " + r.status);
            throw new Error(msg);
          }
          return data;
        });
      });
    });
  }

  /* ---------- تحميل البيانات ---------- */
  function loadMenu() {
    return Promise.all([
      api("/rest/v1/menu_sections?select=*&order=sort.asc,id.asc"),
      api("/rest/v1/menu_items?select=*&order=sort.asc,id.asc")
    ]).then(function (r) {
      state.sections = r[0] || [];
      state.items = r[1] || [];
      renderMenu();
      renderSectionsSheet();
    });
  }

  function loadOrders() {
    return api("/rest/v1/orders?select=*,order_items(id,item_id,name,price,qty)&order=created_at.desc&limit=200")
      .then(function (rows) {
        state.orders = rows || [];
        renderOrders();
        updateBadge();
      });
  }

  function loadAll() {
    if (state.loading) return Promise.resolve();
    state.loading = true;
    return Promise.all([loadMenu(), loadOrders()])
      .catch(function (e) {
        if (String(e.message) === "no_session") { showLogin(); return; }
        toast(errText(e), "err");
      })
      .then(function () { state.loading = false; });
  }

  /* ---------- الشاشات ---------- */
  function showLogin() {
    stopPoll();
    $("#app").hidden = true;
    $("#setup").hidden = true;
    $("#login").hidden = false;
    var em = $("#login-email");
    if (session && session.email) em.value = session.email;
  }
  function showSetup() {
    $("#app").hidden = true;
    $("#login").hidden = true;
    $("#setup").hidden = false;
  }
  function showApp() {
    $("#login").hidden = true;
    $("#setup").hidden = true;
    $("#app").hidden = false;
    switchTab(state.tab);
    loadAll();
    startPoll();
  }

  function switchTab(tab) {
    state.tab = tab;
    Array.prototype.forEach.call(document.querySelectorAll(".tab"), function (b) {
      b.classList.toggle("is-active", b.dataset.tab === tab);
    });
    $("#pane-orders").hidden = tab !== "orders";
    $("#pane-menu").hidden = tab !== "menu";
    if (tab === "orders") loadOrders().catch(function (e) { toast(errText(e), "err"); });
  }

  /* ---------- المنيو ---------- */
  function sectionName(id) {
    var s = state.sections.filter(function (x) { return x.id === id; })[0];
    return s ? s.name : "—";
  }

  function orderedItems() {
    var idx = {};
    state.sections.forEach(function (s, i) { idx[s.id] = i; });
    return state.items.slice().sort(function (a, b) {
      var sa = idx[a.section_id] == null ? 999 : idx[a.section_id];
      var sb = idx[b.section_id] == null ? 999 : idx[b.section_id];
      if (sa !== sb) return sa - sb;
      return (a.sort || 0) - (b.sort || 0);
    });
  }

  function renderMenu() {
    var chips = $("#section-chips");
    chips.textContent = "";
    var counts = {};
    state.items.forEach(function (it) { counts[it.section_id] = (counts[it.section_id] || 0) + 1; });

    function chip(id, label, n) {
      var b = el("button", "chip" + (state.sectionFilter === id ? " is-active" : ""));
      b.type = "button";
      b.appendChild(document.createTextNode(label));
      if (n != null) b.appendChild(el("span", "chip__n", String(n)));
      b.onclick = function () { state.sectionFilter = id; renderMenu(); };
      chips.appendChild(b);
    }
    chip("all", "كل الأقسام", state.items.length);
    var offCount = state.items.filter(function (x) { return !x.available; }).length;
    if (offCount) {
      var offChip = el("button", "chip chip--warn" + (state.onlyOff ? " is-active" : ""));
      offChip.type = "button";
      offChip.appendChild(document.createTextNode("غير المتاح"));
      offChip.appendChild(el("span", "chip__n", String(offCount)));
      offChip.onclick = function () { state.onlyOff = !state.onlyOff; renderMenu(); };
      chips.appendChild(offChip);
    }
    state.sections.forEach(function (s) { chip(s.id, s.name, counts[s.id] || 0); });

    var q = state.search.trim();
    var rows = orderedItems().filter(function (it) {
      if (state.sectionFilter !== "all" && it.section_id !== state.sectionFilter) return false;
      if (state.onlyOff && it.available) return false;
      if (q && it.name.indexOf(q) < 0) return false;
      return true;
    });

    var list = $("#menu-list");
    list.textContent = "";
    if (!rows.length) {
      var msg = q ? "مفيش نتايج لكلمة «" + q + "»."
        : state.onlyOff ? "مفيش أصناف متوقفة دلوقتي — كل حاجة متاحة."
        : "مفيش أصناف في القسم ده. ضيف صنف بالزرار اللي فوق.";
      list.appendChild(el("p", "empty", msg));
      return;
    }
    rows.forEach(function (it) {
      var row = el("button", "item-row" + (it.available ? "" : " is-off"));
      row.type = "button";
      row.onclick = function () { openItem(it); };

      var thumb = el("div", "item-row__thumb");
      if (it.image_url) {
        var img = el("img");
        img.src = it.image_url; img.alt = ""; img.loading = "lazy";
        thumb.appendChild(img);
      } else {
        thumb.textContent = "بدون صورة";
      }

      var mid = el("div");
      mid.appendChild(el("div", "item-row__name", it.name));
      var sub = sectionName(it.section_id);
      if (it.detail) sub += " · " + it.detail;
      mid.appendChild(el("div", "item-row__detail", sub));

      var end = el("div", "item-row__state");
      var price = el("div", "item-row__price" + (it.price == null ? " item-row__price--none" : ""),
        it.price == null ? "اسأل عن السعر" : money(it.price));
      end.appendChild(price);
      end.appendChild(el("span", "pill " + (it.available ? "pill--on" : "pill--off"), it.available ? "متاح" : "غير متاح"));

      row.appendChild(thumb); row.appendChild(mid); row.appendChild(end);
      list.appendChild(row);
    });
  }

  /* ---------- شيت الصنف ---------- */
  function fillSectionSelect(selected) {
    var sel = $("#f-section");
    sel.textContent = "";
    state.sections.forEach(function (s) {
      var o = el("option", null, s.name);
      o.value = s.id;
      if (s.id === selected) o.selected = true;
      sel.appendChild(o);
    });
  }

  function openItem(item) {
    state.editing = item || null;
    state.pendingPhoto = null;
    $("#item-sheet-title").textContent = item ? "تعديل صنف" : "صنف جديد";
    $("#item-delete").hidden = !item;
    fillSectionSelect(item ? item.section_id : (state.sectionFilter !== "all" ? state.sectionFilter : (state.sections[0] && state.sections[0].id)));
    $("#f-name").value = item ? item.name : "";
    $("#f-price").value = item && item.price != null ? item.price : "";
    $("#f-detail").value = item && item.detail ? item.detail : "";
    $("#f-available").checked = item ? !!item.available : true;
    setPhoto(item && item.image_url ? item.image_url : null);
    $("#item-sheet").hidden = false;
    setTimeout(function () { $("#f-name").focus(); }, 60);
  }

  function setPhoto(url) {
    var img = $("#item-photo");
    if (url) { img.src = url; img.hidden = false; $("#item-photo-empty").hidden = true; $("#photo-clear").hidden = false; }
    else { img.removeAttribute("src"); img.hidden = true; $("#item-photo-empty").hidden = false; $("#photo-clear").hidden = true; }
  }

  function closeSheets() {
    $("#item-sheet").hidden = true;
    $("#sections-sheet").hidden = true;
    state.pendingPhoto = null;
  }

  function shrink(file) {
    return createImageBitmap(file).then(function (bmp) {
      var max = 1400;
      var scale = Math.min(1, max / Math.max(bmp.width, bmp.height));
      var w = Math.round(bmp.width * scale), h = Math.round(bmp.height * scale);
      var c = document.createElement("canvas");
      c.width = w; c.height = h;
      c.getContext("2d").drawImage(bmp, 0, 0, w, h);
      return new Promise(function (res) { c.toBlob(function (b) { res(b); }, "image/jpeg", 0.82); });
    });
  }

  function uploadPhoto(itemId, blob) {
    return token().then(function (tk) {
      var path = itemId + "-" + Date.now() + ".jpg";
      return fetch(base() + "/storage/v1/object/" + BUCKET + "/" + path, {
        method: "POST",
        headers: {
          apikey: anonKey(), authorization: "Bearer " + tk,
          "content-type": "image/jpeg", "x-upsert": "true", "cache-control": "max-age=31536000"
        },
        body: blob
      }).then(function (r) {
        if (!r.ok) return r.text().then(function (t) { throw new Error("رفع الصورة فشل (" + r.status + ") " + t.slice(0, 120)); });
        return base() + "/storage/v1/object/public/" + BUCKET + "/" + path;
      });
    });
  }

  function deletePhotoFile(url) {
    var marker = "/storage/v1/object/public/" + BUCKET + "/";
    var i = String(url || "").indexOf(marker);
    if (i < 0) return Promise.resolve();
    var path = url.slice(i + marker.length);
    return token().then(function (tk) {
      return fetch(base() + "/storage/v1/object/" + BUCKET + "/" + path, {
        method: "DELETE", headers: { apikey: anonKey(), authorization: "Bearer " + tk }
      });
    }).catch(function () {});
  }

  function saveItem(ev) {
    ev.preventDefault();
    var editing = state.editing;
    var id = editing ? editing.id : "n" + Date.now().toString(36) + Math.random().toString(36).slice(2, 4);
    var name = $("#f-name").value.trim();
    if (!name) { toast("اكتب اسم الصنف", "err"); return; }
    var priceRaw = $("#f-price").value.trim();
    var payload = {
      id: id,
      section_id: $("#f-section").value,
      name: name,
      detail: $("#f-detail").value.trim() || null,
      price: priceRaw === "" ? null : Number(priceRaw),
      available: $("#f-available").checked
    };
    if (!editing) {
      var same = state.items.filter(function (x) { return x.section_id === payload.section_id; });
      payload.sort = same.reduce(function (m, x) { return Math.max(m, x.sort || 0); }, 0) + 10;
    }

    var btn = $("#item-save");
    var box = $("#photo-box");
    btn.disabled = true;
    var label = btn.textContent;
    var chain = Promise.resolve();
    if (state.pendingPhoto) {
      box.classList.add("is-busy");
      btn.textContent = "بيرفع الصورة…";
      chain = chain.then(function () {
        return uploadPhoto(id, state.pendingPhoto).then(function (url) {
          payload.image_url = url;
          if (editing && editing.image_url) deletePhotoFile(editing.image_url);
        });
      });
    } else if (editing && editing.image_url !== undefined && state.photoCleared) {
      payload.image_url = null;
    }
    state.photoCleared = false;

    chain.then(function () {
      if (editing) return api("/rest/v1/menu_items?id=eq." + encodeURIComponent(id), { method: "PATCH", body: payload, prefer: "return=representation" });
      return api("/rest/v1/menu_items", { method: "POST", body: payload, prefer: "return=representation" });
    }).then(function () {
      closeSheets();
      toast(editing ? "اتحفظ" : "اتضاف الصنف", "ok");
      return loadMenu();
    }).catch(function (e) {
      toast(errText(e), "err");
    }).then(function () {
      btn.disabled = false;
      btn.textContent = label;
      box.classList.remove("is-busy");
    });
  }

  function deleteItem() {
    var editing = state.editing;
    if (!editing) return;
    if (!confirm("تحذف «" + editing.name + "» نهائي؟")) return;
    api("/rest/v1/menu_items?id=eq." + encodeURIComponent(editing.id), { method: "DELETE" })
      .then(function () {
        if (editing.image_url) deletePhotoFile(editing.image_url);
        closeSheets(); toast("اتحذف", "ok"); return loadMenu();
      })
      .catch(function (e) { toast(errText(e), "err"); });
  }

  /* ---------- الأقسام ---------- */
  function renderSectionsSheet() {
    var box = $("#sections-list");
    if (!box) return;
    box.textContent = "";
    var counts = {};
    state.items.forEach(function (it) { counts[it.section_id] = (counts[it.section_id] || 0) + 1; });
    state.sections.forEach(function (s) {
      var row = el("div", "section-row");
      var inp = el("input");
      inp.value = s.name;
      inp.setAttribute("aria-label", "اسم القسم");
      inp.onblur = function () {
        var v = inp.value.trim();
        if (!v || v === s.name) return;
        api("/rest/v1/menu_sections?id=eq." + encodeURIComponent(s.id), { method: "PATCH", body: { name: v } })
          .then(function () { s.name = v; toast("اتحفظ", "ok"); return loadMenu(); })
          .catch(function (e) { inp.value = s.name; toast(errText(e), "err"); });
      };
      var n = el("span", "section-row__n", counts[s.id] || 0);
      var del = el("button", "mini-btn", "×");
      del.type = "button";
      del.title = "حذف القسم";
      del.onclick = function () {
        if (!confirm("تحذف قسم «" + s.name + "» وكل أصنافه (" + (counts[s.id] || 0) + ")؟")) return;
        api("/rest/v1/menu_sections?id=eq." + encodeURIComponent(s.id), { method: "DELETE" })
          .then(function () { toast("اتحذف القسم", "ok"); return loadMenu(); })
          .catch(function (e) { toast(errText(e), "err"); });
      };
      row.appendChild(inp); row.appendChild(n); row.appendChild(del);
      box.appendChild(row);
    });
  }

  function addSection(ev) {
    ev.preventDefault();
    var name = $("#s-name").value.trim();
    if (!name) return;
    var id = "s" + Date.now().toString(36);
    var sort = state.sections.reduce(function (m, s) { return Math.max(m, s.sort || 0); }, 0) + 10;
    api("/rest/v1/menu_sections", { method: "POST", body: { id: id, name: name, sort: sort } })
      .then(function () { $("#s-name").value = ""; toast("اتضاف القسم", "ok"); return loadMenu(); })
      .catch(function (e) { toast(errText(e), "err"); });
  }

  /* ---------- الطلبات ---------- */
  function updateBadge() {
    var n = state.orders.filter(function (o) { return o.status === "new"; }).length;
    var b = $("#orders-badge");
    b.textContent = String(n);
    b.hidden = n === 0;
    document.title = (n ? "(" + n + ") " : "") + "لوحة تحكم كشري زمان";
    if (n > state.lastNew && state.lastNew !== 0) toast("طلب جديد وصل", "ok");
    state.lastNew = n;
  }

  /* طلب مكرر محتمل؟ نفس الموبايل ونفس الصنف أو أصناف متشابهة في آخر ٣٠ دقيقة.
     بنعرضها كتلميح للأدمن بس — مفيش دمج أو رفض أوتوماتيك. */
  var DUP_WINDOW_MS = 30 * 60 * 1000;
  function dupOf(o, all) {
    if (!o || !o.phone || !o.created_at) return null;
    var phone = String(o.phone).replace(/\D/g, "");
    if (!phone) return null;
    var t = new Date(o.created_at).getTime();
    if (!isFinite(t)) return null;
    var mine = {};
    (o.order_items || []).forEach(function (li) { mine[li.name] = true; });
    var best = null;
    (all || []).forEach(function (p) {
      if (!p || p.id === o.id || !p.created_at) return;
      if (String(p.phone || "").replace(/\D/g, "") !== phone) return;
      var pt = new Date(p.created_at).getTime();
      var dt = t - pt;
      if (!isFinite(dt) || dt <= 0 || dt > DUP_WINDOW_MS) return;
      var hit = false;
      (p.order_items || []).forEach(function (li) { if (mine[li.name]) hit = true; });
      if (!hit) return;
      if (!best || dt < best.dt) best = { order: p, dt: dt };
    });
    return best;
  }

  function renderOrders() {
    var chips = $("#order-filters");
    chips.textContent = "";
    ORDER_FILTERS.forEach(function (f) {
      var n = f[0] === "all" ? state.orders.length : state.orders.filter(function (o) { return o.status === f[0]; }).length;
      var b = el("button", "chip" + (state.orderFilter === f[0] ? " is-active" : ""));
      b.type = "button";
      b.appendChild(document.createTextNode(f[1]));
      b.appendChild(el("span", "chip__n", String(n)));
      b.onclick = function () { state.orderFilter = f[0]; renderOrders(); };
      chips.appendChild(b);
    });

    var list = $("#orders-list");
    list.textContent = "";
    var rows = state.orders.filter(function (o) {
      return state.orderFilter === "all" || o.status === state.orderFilter;
    });
    $("#orders-meta").textContent = rows.length + " طلب · آخر تحديث " + new Date().toLocaleTimeString("ar-EG", { hour: "2-digit", minute: "2-digit" });

    if (!rows.length) {
      var noOrdersAtAll = !state.orders.length;
      var emptyMsg = noOrdersAtAll
        ? "مفيش طلبات لسه. أي طلب يجي من الموقع هيظهر هنا لوحده، والصفحة بتحدّث نفسها كل ٢٠ ثانية."
        : state.orderFilter === "new" ? "مفيش طلبات جديدة دلوقتي."
        : "مفيش طلبات في الحالة دي.";
      list.appendChild(el("p", "empty", emptyMsg));
      return;
    }
    rows.forEach(function (o) {
      var card = el("article", "order-card" + (o.status === "new" ? " order-card--new" : ""));
      card.id = "ord-" + o.id;
      var top = el("div", "order-card__top");
      top.appendChild(el("span", "order-card__ref", o.ref || "—"));
      var dup = dupOf(o, state.orders);
      if (dup) {
        var mins = Math.max(1, Math.round(dup.dt / 60000));
        var badge = el("button", "order-card__dup", "طلب مكرر محتمل؟ · " + (dup.order.ref || "") + " (من " + mins + " دقيقة)");
        badge.type = "button";
        badge.title = "نفس الموبايل ونفس صنف أو أكتر، والطلب اللي قبله لسه جديد";
        badge.onclick = function () {
          state.orderFilter = "all";
          renderOrders();
          setTimeout(function () {
            var target = document.getElementById("ord-" + dup.order.id);
            if (!target) return;
            target.scrollIntoView({ block: "center", behavior: "smooth" });
            target.classList.add("order-card--flash");
            setTimeout(function () { target.classList.remove("order-card--flash"); }, 2400);
          }, 80);
        };
        top.appendChild(badge);
      }
      top.appendChild(el("span", "st " + (STATUS[o.status] || {}).cls, (STATUS[o.status] || {}).label || o.status));
      top.appendChild(el("span", "order-card__sum", money(o.subtotal)));
      card.appendChild(top);

      var who = el("div", "order-card__who");
      var line = el("div");
      line.appendChild(el("strong", null, o.customer_name));
      line.appendChild(document.createTextNode(" · " + (o.mode === "pickup" ? "استلام من الفرع" : "توصيل")));
      who.appendChild(line);
      var phone = el("a", null, o.phone);
      phone.href = "tel:" + o.phone;
      who.appendChild(phone);
      var where = o.mode === "pickup" ? (o.branch || "") : [o.address, o.branch].filter(Boolean).join(" · ");
      if (where) who.appendChild(el("div", "small muted", where));
      who.appendChild(el("div", "small muted", when(o.created_at)));
      card.appendChild(who);

      if (o.order_items && o.order_items.length) {
        var ul = el("ul", "order-card__lines");
        o.order_items.forEach(function (li) {
          var row = el("li");
          row.appendChild(el("b", null, "×" + li.qty));
          row.appendChild(el("span", null, li.name));
          row.appendChild(el("span", null, money(li.price * li.qty)));
          ul.appendChild(row);
        });
        card.appendChild(ul);
      }
      if (o.notes) card.appendChild(el("div", "order-card__note", "ملاحظات: " + o.notes));

      var acts = el("div", "order-card__actions");
      var st = STATUS[o.status] || {};
      if (st.next) {
        var next = el("button", "btn btn--primary btn--sm", st.nextLabel);
        next.type = "button";
        next.onclick = function () { setStatus(o, st.next); };
        acts.appendChild(next);
      }
      if (o.status !== "done" && o.status !== "cancelled") {
        var cancel = el("button", "btn btn--ghost btn--sm", "إلغاء الطلب");
        cancel.type = "button";
        cancel.onclick = function () { if (confirm("تلغي الطلب " + (o.ref || "") + "؟")) setStatus(o, "cancelled"); };
        acts.appendChild(cancel);
      }
      if (o.status === "cancelled" || o.status === "done") {
        var back = el("button", "btn btn--ghost btn--sm", "رجّعه جديد");
        back.type = "button";
        back.onclick = function () { setStatus(o, "new"); };
        acts.appendChild(back);
      }
      card.appendChild(acts);
      list.appendChild(card);
    });
  }

  function setStatus(o, status) {
    var old = o.status;
    o.status = status;
    renderOrders(); updateBadge();
    api("/rest/v1/orders?id=eq." + o.id, {
      method: "PATCH",
      body: { status: status, status_updated_at: new Date().toISOString() }
    }).then(function () { toast("اتحدثت الحالة: " + (STATUS[status] || {}).label, "ok"); })
      .catch(function (e) { o.status = old; renderOrders(); updateBadge(); toast(errText(e), "err"); });
  }

  /* ---------- الپولنج ---------- */
  function startPoll() {
    stopPoll();
    var ms = CFG.POLL_MS || 20000;
    state.pollTimer = setInterval(function () {
      if (document.visibilityState !== "visible") return;
      if (state.tab !== "orders") { loadOrders().catch(function () {}); return; }
      loadOrders().catch(function () {});
    }, ms);
  }
  function stopPoll() { if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; } }

  /* ---------- ربط الأحداث ---------- */
  function bind() {
    $("#login-form").addEventListener("submit", function (e) {
      e.preventDefault();
      var btn = $("#login-btn"), err = $("#login-err");
      err.hidden = true; btn.disabled = true; btn.textContent = "بيدخل…";
      login($("#login-email").value.trim(), $("#login-pass").value)
        .then(function () { $("#login-pass").value = ""; showApp(); })
        .catch(function (ex) { err.textContent = String(ex.message || ex); err.hidden = false; })
        .then(function () { btn.disabled = false; btn.textContent = "دخول"; });
    });

    Array.prototype.forEach.call(document.querySelectorAll(".tab"), function (b) {
      b.addEventListener("click", function () { switchTab(b.dataset.tab); });
    });
    $("#refresh-btn").addEventListener("click", function () { loadAll().then(function () { toast("اتحدث", "ok"); }); });
    $("#logout-btn").addEventListener("click", function () {
      var tk = session && session.access_token;
      clearSession(); showLogin();
      if (tk) fetch(base() + "/auth/v1/logout", { method: "POST", headers: { apikey: anonKey(), authorization: "Bearer " + tk } }).catch(function () {});
    });

    $("#menu-search").addEventListener("input", function (e) { state.search = e.target.value; renderMenu(); });
    $("#add-item-btn").addEventListener("click", function () {
      if (!state.sections.length) { toast("اعمل قسم الأول", "err"); return; }
      openItem(null);
    });
    $("#sections-btn").addEventListener("click", function () { $("#sections-sheet").hidden = false; });
    $("#section-form").addEventListener("submit", addSection);
    $("#item-form").addEventListener("submit", saveItem);
    $("#item-delete").addEventListener("click", deleteItem);

    $("#photo-pick").addEventListener("click", function () { $("#photo-input").click(); });
    $("#photo-input").addEventListener("change", function (e) {
      var f = e.target.files && e.target.files[0];
      e.target.value = "";
      if (!f) return;
      shrink(f).then(function (blob) {
        state.pendingPhoto = blob;
        state.photoCleared = false;
        setPhoto(URL.createObjectURL(blob));
      }).catch(function () { toast("مش قادر أقرا الصورة دي", "err"); });
    });
    $("#photo-clear").addEventListener("click", function () {
      state.pendingPhoto = null; state.photoCleared = true; setPhoto(null);
    });

    Array.prototype.forEach.call(document.querySelectorAll("[data-close]"), function (n) {
      n.addEventListener("click", closeSheets);
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape") closeSheets();
    });
  }

  /* ---------- بدء ---------- */
  function boot() {
    bind();
    if (!configured()) { showSetup(); return; }
    if (loadSession()) showApp(); else showLogin();
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
