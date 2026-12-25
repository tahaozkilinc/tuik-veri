// ---------------------------------------------------------------------------
// localStorage önbelleği — her panel sekmesi açıldığında (hatta sayfa her
// yenilendiğinde) Supabase'den tam veri setini yeniden çekmek gereksiz ve
// yavaş: kaynaklar en hızlı 15 dakikada (Ticaret Borsası canlandığında),
// çoğu günde/ayda/haftada bir güncelleniyor. Her panel kendi verisini bir
// TTL ile önbelleğe alır; süre dolmadan önceki açılışlarda hiç ağ isteği
// atılmaz, sayfa anında önbellekten render olur.
window.__supaCache = (function () {
  const PREFIX = "tuik-dash-cache:";
  function get(key, ttlMs) {
    try {
      const raw = localStorage.getItem(PREFIX + key);
      if (!raw) return null;
      const entry = JSON.parse(raw);
      if (!entry || typeof entry.t !== "number" || Date.now() - entry.t > ttlMs) return null;
      return entry.v;
    } catch (e) {
      return null;
    }
  }
  // localStorage'a sığmayan (kota dolu) büyük veri setlerinde de üstteki
  // "Canlı — …" rozeti doğru zamanı göstersin diye çekilme anı bellekte de tutulur.
  const memTimes = {};
  function set(key, value) {
    memTimes[key] = Date.now();
    try {
      localStorage.setItem(PREFIX + key, JSON.stringify({ t: Date.now(), v: value }));
    } catch (e) {
      // kota dolu / gizli sekme — önbellek olmadan da sayfa normal çalışır
    }
  }
  function clearAll() {
    try {
      Object.keys(localStorage)
        .filter(k => k.startsWith(PREFIX))
        .forEach(k => localStorage.removeItem(k));
    } catch (e) {
      // yoksay
    }
  }
  // bir anahtarın en son GERÇEKTEN çekildiği an (önbellekten okunsa bile) —
  // üst durum rozetinin her sekmede doğru "son çekilme" zamanını göstermesi
  // için (get() sadece veriyi döner, zamanı değil).
  function getTime(key) {
    try {
      const raw = localStorage.getItem(PREFIX + key);
      if (raw) {
        const entry = JSON.parse(raw);
        if (entry && typeof entry.t === "number") return entry.t;
      }
    } catch (e) {
      // yoksay — bellekteki zamana düş
    }
    return memTimes[key] || null;
  }
  return { get, set, clearAll, getTime };
})();

document.getElementById("refresh-data").addEventListener("click", () => {
  window.__supaCache.clearAll();
  location.reload();
});

// ---------------------------------------------------------------------------
// Supabase/PostgREST tek istekte en fazla 1000 satır döner — büyüyen
// tablolarda (TÜRİB/GTB artık 10.000+ satır) sayfaları SIRAYLA (await
// döngüsüyle) çekmek 10+ saniyeye çıkabiliyordu ve bu süre boyunca arayüz
// yükleniyor göstergesi olmadığı için "veri yok / bozuk" gibi görünüyordu.
// İlk sayfayı Prefer: count=exact ile isteyip toplam satır sayısını
// content-range'den öğrenip kalan sayfaları PARALEL çekiyoruz.
// İLK ZİYARET HATASININ KÖK NEDENİ: önbelleği boş bir tarayıcıda bir sekme
// 40-60 sayfayı AYNI ANDA istiyordu ve bunlardan TEK BİRİ ağda koparsa /
// zaman aşımına uğrarsa / sunucu anlık 5xx dönerse Promise.all tüm sekmeyi
// "Veri çekilemedi"ye düşürüyordu; tekrar deneme yoktu. Siteyi daha önce
// açmış bilgisayarlar veriyi localStorage'dan okuyup hiç ağa çıkmadığı için
// hata yalnızca ilk açılışlarda (ve yavaş/kararsız ağlarda) görülüyordu.
// Artık her sayfa isteği: 30 sn zaman aşımı, ağ/5xx/429 hatasında artan
// beklemeyle 4 deneme; site genelinde aynı anda en fazla 8 istek.
const FETCH_TIMEOUT_MS = 30000;
const FETCH_RETRY_WAITS_MS = [0, 800, 2500, 6000];
const FETCH_MAX_CONCURRENT = 8;
const __fetchSlots = { active: 0, queue: [] };
function __acquireFetchSlot() {
  return new Promise(resolve => {
    if (__fetchSlots.active < FETCH_MAX_CONCURRENT) { __fetchSlots.active++; resolve(); }
    else __fetchSlots.queue.push(resolve);
  });
}
function __releaseFetchSlot() {
  const next = __fetchSlots.queue.shift();
  if (next) next(); else __fetchSlots.active--;
}
async function fetchPageWithRetry(url, headers) {
  let lastErr = null;
  for (const wait of FETCH_RETRY_WAITS_MS) {
    if (wait) await new Promise(r => setTimeout(r, wait));
    await __acquireFetchSlot();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(url, { headers, signal: ctrl.signal });
      if (!res.ok) {
        const err = new Error(`Supabase istek hatası: ${res.status}`);
        // 4xx (429/408 hariç) kalıcıdır — tekrar denemek boşuna
        err.retryable = res.status >= 500 || res.status === 429 || res.status === 408;
        throw err;
      }
      const data = await res.json(); // gövde yarıda kesilirse burada hata verir -> tekrar denenir
      return { data, contentRange: res.headers.get("content-range") || "" };
    } catch (e) {
      lastErr = e;
      if (e && e.retryable === false) break;
    } finally {
      clearTimeout(timer);
      __releaseFetchSlot();
    }
  }
  throw lastErr;
}
async function fetchAllPagesParallel(url, headers) {
  const pageSize = 1000;
  const first = await fetchPageWithRetry(url, Object.assign({}, headers, { Range: `0-${pageSize - 1}`, Prefer: "count=exact" }));
  const total = parseInt(first.contentRange.split("/")[1], 10);
  if (!Number.isFinite(total) || total <= first.data.length) return first.data;
  const pages = [];
  for (let from = pageSize; from < total; from += pageSize) {
    pages.push(fetchPageWithRetry(url, Object.assign({}, headers, { Range: `${from}-${from + pageSize - 1}` })).then(p => p.data));
  }
  const restPages = await Promise.all(pages);
  return first.data.concat(...restPages);
}

// ---------------------------------------------------------------------------
// Üst durum rozeti — hangi sekme/alt sekme aktifse ONUN canlı verisinin en
// son çekildiği an gösterilir (kayıt sayısı yok). Her panel, aktif olduğunda
// (önbellekten de gelse) __updateStatusFromCache'i kendi önbellek anahtarıyla
// çağırır; bu yüzden rozet sekmeler arası geçişte her zaman doğru kalır.
window.__setStatus = function (text, ok) {
  const dot = document.getElementById("status-dot");
  const label = document.getElementById("status-text");
  label.textContent = text;
  dot.style.background = ok ? "var(--good)" : "var(--bad)";
};
window.__updateStatusFromCache = function (keys) {
  const list = Array.isArray(keys) ? keys : [keys];
  const times = list.map(k => window.__supaCache.getTime(k)).filter(t => t != null);
  if (!times.length) return;
  const latest = Math.max(...times);
  window.__setStatus("Canlı — " + new Date(latest).toLocaleString("tr-TR"), true);
};

// ---------------------------------------------------------------------------
// Site geneli dil altyapısı — her panel IIFE'si kendi applyLanguage(lang)
// fonksiyonunu window.__registerI18nPanel ile kaydeder (panel henüz hiç
// veri çekmemişse applyLanguage sadece sabit metinleri günceller, zararsız).
// Header'daki tek TR/EN/RU toggle tıklanınca window.__setAppLang TÜM kayıtlı
// panelleri aynı anda günceller; tercih localStorage'da saklanıp sayfa
// yenilenince korunuyor. <html lang> attribute'u da güncelleniyor — CSS
// text-transform:uppercase'in yanlış locale'de büyütme yapmaması için
// (bkz. KTB'de bulunan "HIGHEST" -> "HİGHEST" bug'ı).
window.__appLang = "tr";
const __i18nPanels = [];
window.__registerI18nPanel = function (applyFn) {
  __i18nPanels.push(applyFn);
};

// Sayfa başlığı/üst sekme çubuğu/Ticaret Borsası alt sekmeleri gibi tek bir
// panele ait olmayan, paylaşılan "chrome" metinleri — her panelin kendi
// applyLanguage'ı yerine burada, tek seferde çevriliyor.
const SHARED_STRINGS = {
  tr: {
    eyebrow: "Özel Ticaret Sistemi",
    tabTuik: "TÜİK Dış Ticaret", tabWasde: "WASDE Raporu", tabExchange: "Ticaret Borsası", tabEsr: "ABD İhracat Satışları",
    subtabSummary: "Özet",
    refreshTitle: "Önbelleği temizle, en güncel veriyi çek",
    themeTitle: "Tema değiştir",
  },
  en: {
    eyebrow: "Private Trade System",
    tabTuik: "TurkStat Foreign Trade", tabWasde: "WASDE Report", tabExchange: "Commodity Exchange", tabEsr: "US Export Sales",
    subtabSummary: "Summary",
    refreshTitle: "Clear cache, fetch the latest data",
    themeTitle: "Switch theme",
  },
  ru: {
    eyebrow: "Частная торговая система",
    tabTuik: "Внешняя торговля (TurkStat)", tabWasde: "Отчёт WASDE", tabExchange: "Товарная биржа", tabEsr: "Экспортные продажи США",
    subtabSummary: "Сводка",
    refreshTitle: "Очистить кэш, загрузить последние данные",
    themeTitle: "Сменить тему",
  },
};
function applySharedChrome(lang) {
  const s = SHARED_STRINGS[lang];
  const eyebrow = document.getElementById("app-eyebrow"); // başlık yazısı kaldırıldı (kullanıcı talebi)
  if (eyebrow) eyebrow.textContent = s.eyebrow;
  document.getElementById("tab-tuik").textContent = s.tabTuik;
  document.getElementById("tab-wasde").textContent = s.tabWasde;
  document.getElementById("tab-exchange").textContent = s.tabExchange;
  document.getElementById("tab-esr").textContent = s.tabEsr;
  document.getElementById("subtab-summary").textContent = s.subtabSummary;
  document.getElementById("refresh-data").title = s.refreshTitle;
  document.getElementById("theme-toggle").title = s.themeTitle;
}

window.__setAppLang = function (lang) {
  window.__appLang = lang;
  try { localStorage.setItem("tuik-dash-lang", lang); } catch (e) { /* kota dolu / gizli sekme — tercih bu oturumda kalır */ }
  document.documentElement.setAttribute("lang", lang);
  document.querySelectorAll("#app-lang-toggle .seg").forEach(b => b.classList.toggle("active", b.dataset.lang === lang));
  applySharedChrome(lang);
  __i18nPanels.forEach(fn => { try { fn(lang); } catch (e) { console.error(e); } });
};
document.getElementById("app-lang-toggle").querySelectorAll(".seg").forEach(btn => {
  btn.addEventListener("click", () => window.__setAppLang(btn.dataset.lang));
});

// Ülke adları çeviri sözlüğü — TÜİK ve ESR panelleri ortak kullanıyor
// (trade_stats/esr_* tablolarındaki ham Türkçe country_name/partner_name
// değerleri buradan EN/RU'ya çevriliyor; kapalı küme değil ama 1 yıl+
// gerçek veriden çekilmiş, dünya üzerindeki ülkelerin tamamına yakını).
  const COUNTRY_NAMES_I18N = {
    "Fransa": { en: "France", ru: "Франция" },
    "Portekiz": { en: "Portugal", ru: "Португалия" },
    "İspanya": { en: "Spain", ru: "Испания" },
    "Belçika": { en: "Belgium", ru: "Бельгия" },
    "Belçika-Lüksemburg": { en: "Belgium-Luxembourg", ru: "Бельгия-Люксембург" },
    "Fas": { en: "Morocco", ru: "Марокко" },
    "Cezayir": { en: "Algeria", ru: "Алжир" },
    "Tunus": { en: "Tunisia", ru: "Тунис" },
    "Libya": { en: "Libya", ru: "Ливия" },
    "Mısır": { en: "Egypt", ru: "Египет" },
    "Sudan": { en: "Sudan", ru: "Судан" },
    "Güney Sudan": { en: "South Sudan", ru: "Южный Судан" },
    "Moritanya": { en: "Mauritania", ru: "Мавритания" },
    "Mali": { en: "Mali", ru: "Мали" },
    "Burkina Faso": { en: "Burkina Faso", ru: "Буркина-Фасо" },
    "İzlanda": { en: "Iceland", ru: "Исландия" },
    "Nijer": { en: "Niger", ru: "Нигер" },
    "Çad": { en: "Chad", ru: "Чад" },
    "Cabo Verde": { en: "Cabo Verde", ru: "Кабо-Верде" },
    "Senegal": { en: "Senegal", ru: "Сенегал" },
    "Gambiya": { en: "Gambia", ru: "Гамбия" },
    "Gine Bissau": { en: "Guinea-Bissau", ru: "Гвинея-Бисау" },
    "Gine": { en: "Guinea", ru: "Гвинея" },
    "Sierra Leone": { en: "Sierra Leone", ru: "Сьерра-Леоне" },
    "Liberya": { en: "Liberia", ru: "Либерия" },
    "Kotdivuar": { en: "Côte d'Ivoire", ru: "Кот-д'Ивуар" },
    "Gana": { en: "Ghana", ru: "Гана" },
    "Norveç": { en: "Norway", ru: "Норвегия" },
    "Togo": { en: "Togo", ru: "Того" },
    "Benin": { en: "Benin", ru: "Бенин" },
    "Nijerya": { en: "Nigeria", ru: "Нигерия" },
    "Hollanda": { en: "Netherlands", ru: "Нидерланды" },
    "İsveç": { en: "Sweden", ru: "Швеция" },
    "Kamerun": { en: "Cameroon", ru: "Камерун" },
    "Orta Afrika Cumhuriyeti": { en: "Central African Republic", ru: "Центральноафриканская Республика" },
    "Ekvator Ginesi": { en: "Equatorial Guinea", ru: "Экваториальная Гвинея" },
    "Sao Tome ve Prinsipe": { en: "São Tomé and Príncipe", ru: "Сан-Томе и Принсипи" },
    "Gabon": { en: "Gabon", ru: "Габон" },
    "Kongo": { en: "Congo", ru: "Конго" },
    "Finlandiya": { en: "Finland", ru: "Финляндия" },
    "Kongo Demokratik Cumhuriyeti": { en: "Democratic Republic of the Congo", ru: "Демократическая Республика Конго" },
    "Ruanda": { en: "Rwanda", ru: "Руанда" },
    "Burundi": { en: "Burundi", ru: "Бурунди" },
    "Angola": { en: "Angola", ru: "Ангола" },
    "Etiyopya": { en: "Ethiopia", ru: "Эфиопия" },
    "Eritre": { en: "Eritrea", ru: "Эритрея" },
    "Cibuti": { en: "Djibouti", ru: "Джибути" },
    "Somali": { en: "Somalia", ru: "Сомали" },
    "Kenya": { en: "Kenya", ru: "Кения" },
    "Uganda": { en: "Uganda", ru: "Уганда" },
    "Tanzanya": { en: "Tanzania", ru: "Танзания" },
    "Seyşeller": { en: "Seychelles", ru: "Сейшельские Острова" },
    "İsviçre": { en: "Switzerland", ru: "Швейцария" },
    "Mozambik": { en: "Mozambique", ru: "Мозамбик" },
    "Madagaskar": { en: "Madagascar", ru: "Мадагаскар" },
    "Mauritius": { en: "Mauritius", ru: "Маврикий" },
    "Komorlar Birliği": { en: "Union of the Comoros", ru: "Союз Коморских Островов" },
    "Mayotte": { en: "Mayotte", ru: "Майотта" },
    "Zambia": { en: "Zambia", ru: "Замбия" },
    "Avusturya": { en: "Austria", ru: "Австрия" },
    "Zimbabve": { en: "Zimbabwe", ru: "Зимбабве" },
    "Malavi": { en: "Malawi", ru: "Малави" },
    "Güney Afrika Cumhuriyeti": { en: "Republic of South Africa", ru: "Южно-Африканская Республика" },
    "Namibya": { en: "Namibia", ru: "Намибия" },
    "Güney Afrika": { en: "South Africa", ru: "Южная Африка" },
    "Botsvana": { en: "Botswana", ru: "Ботсвана" },
    "Esvatini": { en: "Eswatini", ru: "Эсватини" },
    "Lesotho": { en: "Lesotho", ru: "Лесото" },
    "Almanya": { en: "Germany", ru: "Германия" },
    "ABD": { en: "USA", ru: "США" },
    "Kanada": { en: "Canada", ru: "Канада" },
    "Meksika": { en: "Mexico", ru: "Мексика" },
    "Guatemala": { en: "Guatemala", ru: "Гватемала" },
    "Belize": { en: "Belize", ru: "Белиз" },
    "Honduras": { en: "Honduras", ru: "Гондурас" },
    "El Salvador": { en: "El Salvador", ru: "Сальвадор" },
    "Nikaragua": { en: "Nicaragua", ru: "Никарагуа" },
    "Kostarika": { en: "Costa Rica", ru: "Коста-Рика" },
    "Panama": { en: "Panama", ru: "Панама" },
    "Küba": { en: "Cuba", ru: "Куба" },
    "St. Kitts ve Nevis": { en: "St. Kitts and Nevis", ru: "Сент-Китс и Невис" },
    "Haiti": { en: "Haiti", ru: "Гаити" },
    "Bahamalar": { en: "Bahamas", ru: "Багамские Острова" },
    "Türk ve Caicos Ad.": { en: "Turks and Caicos Islands", ru: "Теркс и Кайкос" },
    "Dominik Cumhuriyeti": { en: "Dominican Republic", ru: "Доминиканская Республика" },
    "Antigua ve Barbuda": { en: "Antigua and Barbuda", ru: "Антигуа и Барбуда" },
    "Malta": { en: "Malta", ru: "Мальта" },
    "Dominik": { en: "Dominica", ru: "Доминика" },
    "Jamaika": { en: "Jamaica", ru: "Ямайка" },
    "St. Lucia": { en: "St. Lucia", ru: "Сент-Люсия" },
    "St. Vincent ve Grenadines": { en: "St. Vincent and the Grenadines", ru: "Сент-Винсент и Гренадины" },
    "Barbados": { en: "Barbados", ru: "Барбадос" },
    "Trinidad ve Tobago": { en: "Trinidad and Tobago", ru: "Тринидад и Тобаго" },
    "Grenada": { en: "Grenada", ru: "Гренада" },
    "Aruba": { en: "Aruba", ru: "Аруба" },
    "Curaçao": { en: "Curaçao", ru: "Кюрасао" },
    "Hollanda Antilleri": { en: "Netherlands Antilles", ru: "Нидерландские Антильские острова" },
    "Kolombiya": { en: "Colombia", ru: "Колумбия" },
    "Venezuela": { en: "Venezuela", ru: "Венесуэла" },
    "Guyana": { en: "Guyana", ru: "Гайана" },
    "Surinam": { en: "Suriname", ru: "Суринам" },
    "İtalya": { en: "Italy", ru: "Италия" },
    "Ekvator": { en: "Ecuador", ru: "Эквадор" },
    "Peru": { en: "Peru", ru: "Перу" },
    "Brezilya": { en: "Brazil", ru: "Бразилия" },
    "Şili": { en: "Chile", ru: "Чили" },
    "Bolivya": { en: "Bolivia", ru: "Боливия" },
    "Paraguay": { en: "Paraguay", ru: "Парагвай" },
    "Uruguay": { en: "Uruguay", ru: "Уругвай" },
    "Arjantin": { en: "Argentina", ru: "Аргентина" },
    "Estonya": { en: "Estonia", ru: "Эстония" },
    "Letonya": { en: "Latvia", ru: "Латвия" },
    "Litvanya": { en: "Lithuania", ru: "Литва" },
    "Birleşik Krallık": { en: "United Kingdom", ru: "Великобритания" },
    "Polonya": { en: "Poland", ru: "Польша" },
    "Kuzey Kıbrıs Türk Cum.": { en: "Turkish Republic of Northern Cyprus", ru: "Турецкая Республика Северного Кипра" },
    "Lübnan": { en: "Lebanon", ru: "Ливан" },
    "Suriye": { en: "Syria", ru: "Сирия" },
    "Çekya": { en: "Czechia", ru: "Чехия" },
    "Irak": { en: "Iraq", ru: "Ирак" },
    "İran": { en: "Iran", ru: "Иран" },
    "İsrail": { en: "Israel", ru: "Израиль" },
    "Filistin Devleti": { en: "State of Palestine", ru: "Государство Палестина" },
    "Ürdün": { en: "Jordan", ru: "Иордания" },
    "Slovakya": { en: "Slovakia", ru: "Словакия" },
    "Suudi Arabistan": { en: "Saudi Arabia", ru: "Саудовская Аравия" },
    "Kuveyt": { en: "Kuwait", ru: "Кувейт" },
    "Macaristan": { en: "Hungary", ru: "Венгрия" },
    "Bahreyn": { en: "Bahrain", ru: "Бахрейн" },
    "Katar": { en: "Qatar", ru: "Катар" },
    "BAE": { en: "UAE", ru: "ОАЭ" },
    "Umman": { en: "Oman", ru: "Оман" },
    "Yemen": { en: "Yemen", ru: "Йемен" },
    "Romanya": { en: "Romania", ru: "Румыния" },
    "Afganistan": { en: "Afghanistan", ru: "Афганистан" },
    "Pakistan": { en: "Pakistan", ru: "Пакистан" },
    "Hindistan": { en: "India", ru: "Индия" },
    "Bangladeş": { en: "Bangladesh", ru: "Бангладеш" },
    "Maldivler": { en: "Maldives", ru: "Мальдивы" },
    "Sri Lanka": { en: "Sri Lanka", ru: "Шри-Ланка" },
    "Nepal": { en: "Nepal", ru: "Непал" },
    "Butan": { en: "Bhutan", ru: "Бутан" },
    "Myanmar": { en: "Myanmar", ru: "Мьянма" },
    "Bulgaristan": { en: "Bulgaria", ru: "Болгария" },
    "Tayland": { en: "Thailand", ru: "Таиланд" },
    "Laos": { en: "Laos", ru: "Лаос" },
    "Vietnam": { en: "Vietnam", ru: "Вьетнам" },
    "Kamboçya": { en: "Cambodia", ru: "Камбоджа" },
    "İrlanda": { en: "Ireland", ru: "Ирландия" },
    "Arnavutluk": { en: "Albania", ru: "Албания" },
    "Endonezya": { en: "Indonesia", ru: "Индонезия" },
    "Malezya": { en: "Malaysia", ru: "Малайзия" },
    "Bruney": { en: "Brunei", ru: "Бруней" },
    "Singapur": { en: "Singapore", ru: "Сингапур" },
    "Filipinler": { en: "Philippines", ru: "Филиппины" },
    "Moğolistan": { en: "Mongolia", ru: "Монголия" },
    "Ukrayna": { en: "Ukraine", ru: "Украина" },
    "Çin": { en: "China", ru: "Китай" },
    "Güney Kore": { en: "South Korea", ru: "Южная Корея" },
    "Belarus": { en: "Belarus", ru: "Беларусь" },
    "Japonya": { en: "Japan", ru: "Япония" },
    "Tayvan": { en: "Taiwan", ru: "Тайвань" },
    "Moldova": { en: "Moldova", ru: "Молдова" },
    "Hong Kong": { en: "Hong Kong", ru: "Гонконг" },
    "Makao": { en: "Macau", ru: "Макао" },
    "Rusya Federasyonu": { en: "Russian Federation", ru: "Российская Федерация" },
    "Gürcistan": { en: "Georgia", ru: "Грузия" },
    "Azerbaycan": { en: "Azerbaijan", ru: "Азербайджан" },
    "Kazakistan": { en: "Kazakhstan", ru: "Казахстан" },
    "Danimarka": { en: "Denmark", ru: "Дания" },
    "Türkmenistan": { en: "Turkmenistan", ru: "Туркменистан" },
    "Avustralya": { en: "Australia", ru: "Австралия" },
    "Papua Yeni Gine": { en: "Papua New Guinea", ru: "Папуа — Новая Гвинея" },
    "Yeni Zelanda": { en: "New Zealand", ru: "Новая Зеландия" },
    "Yeni Kaledonya": { en: "New Caledonia", ru: "Новая Каледония" },
    "Özbekistan": { en: "Uzbekistan", ru: "Узбекистан" },
    "Fiji": { en: "Fiji", ru: "Фиджи" },
    "Tacikistan": { en: "Tajikistan", ru: "Таджикистан" },
    "Kırgızistan": { en: "Kyrgyzstan", ru: "Киргизия" },
    "Amerikan Samoası": { en: "American Samoa", ru: "Американское Самоа" },
    "Yunanistan": { en: "Greece", ru: "Греция" },
    "Slovenya": { en: "Slovenia", ru: "Словения" },
    "Hırvatistan": { en: "Croatia", ru: "Хорватия" },
    "Bosna-Hersek": { en: "Bosnia and Herzegovina", ru: "Босния и Герцеговина" },
    "Kosova": { en: "Kosovo", ru: "Косово" },
    "Belirlenemeyen Ülke ve Bölgeler": { en: "Unspecified Countries and Regions", ru: "Неустановленные страны и регионы" },
    "Kuzey Makedonya": { en: "North Macedonia", ru: "Северная Македония" },
    "Antalya Serbest Bölgesi": { en: "Antalya Free Zone", ru: "Свободная зона Анталья" },
    "AHL Serbest Bölgesi": { en: "AHL Free Zone", ru: "Свободная зона AHL" },
    "İstanbul Endüstri ve Tic.Serb.Böl.": { en: "Istanbul Industry and Trade Free Zone", ru: "Свободная зона Стамбул (пром. и торг.)" },
    "Ege Serbest Bölgesi": { en: "Aegean Free Zone", ru: "Эгейская свободная зона" },
    "Mersin Serbest Bölgesi": { en: "Mersin Free Zone", ru: "Свободная зона Мерсин" },
    "Trakya Serbest Bölgesi": { en: "Thrace Free Zone", ru: "Свободная зона Фракия" },
    "Trabzon Serbest Bölgesi": { en: "Trabzon Free Zone", ru: "Свободная зона Трабзон" },
    "Mardin Serbest Bölgesi": { en: "Mardin Free Zone", ru: "Свободная зона Мардин" },
    "Karadağ": { en: "Montenegro", ru: "Черногория" },
    "İzmir Serbest Bölgesi": { en: "Izmir Free Zone", ru: "Свободная зона Измир" },
    "Yumurtalık Serbest Bölgesi": { en: "Yumurtalık Free Zone", ru: "Свободная зона Юмурталык" },
    "Rize Serbest Bölgesi": { en: "Rize Free Zone", ru: "Свободная зона Ризе" },
    "Samsun Serbest Bölgesi": { en: "Samsun Free Zone", ru: "Свободная зона Самсун" },
    "Kayseri Serbest Bölgesi": { en: "Kayseri Free Zone", ru: "Свободная зона Кайсери" },
    "Çorlu Avrupa Serbest Bölgesi": { en: "Çorlu European Free Zone", ru: "Европейская свободная зона Чорлу" },
    "Gaziantep Serbest Bölgesi": { en: "Gaziantep Free Zone", ru: "Свободная зона Газиантеп" },
    "Bursa Serbest Bölgesi": { en: "Bursa Free Zone", ru: "Свободная зона Бурса" },
    "Sırbistan": { en: "Serbia", ru: "Сербия" },
    "Kocaeli Serbest Bölgesi": { en: "Kocaeli Free Zone", ru: "Свободная зона Коджаэли" },
  };
function translateCountryName(name, lang) {
  if (lang === "tr" || !name) return name;
  const entry = COUNTRY_NAMES_I18N[name];
  return entry ? entry[lang] : name;
}

// ---------------------------------------------------------------------------
// Sayfalama yardımcıları — Ticaret Borsası'ndaki 4 tablo da (Özet/TÜRİB/UZTB/
// KTB) aynı düzeni paylaşıyor: veri zaten TAMAMEN çekilip önbelleğe alınmış
// durumda, sayfa geçişi sadece o aralığı diziden kesip DOM'a basıyor — her
// sayfa için YENİ bir Supabase isteği atılmıyor (ağ/"token" maliyeti sıfır,
// tamamı istemci tarafında).
function paginateRows(sortedArray, page, rowLimit) {
  const total = sortedArray.length;
  const totalPages = Math.max(1, Math.ceil(total / rowLimit));
  const clampedPage = Math.min(Math.max(0, page), totalPages - 1);
  const start = clampedPage * rowLimit;
  const slice = sortedArray.slice(start, start + rowLimit);
  return { slice, page: clampedPage, totalPages, start, end: start + slice.length, total };
}
function updatePagerUI(prefix, info) {
  document.getElementById(prefix + "-pager-label").textContent = info.total
    ? `${info.start + 1}–${info.end} / ${info.total.toLocaleString(window.__appLang === "tr" ? "tr-TR" : window.__appLang === "ru" ? "ru-RU" : "en-US")}`
    : "0 / 0";
  document.getElementById(prefix + "-page-prev").disabled = info.page <= 0;
  document.getElementById(prefix + "-page-next").disabled = info.page >= info.totalPages - 1;
}

(function () {
  "use strict";

  const cfg = window.TUIK_DASHBOARD_CONFIG;
  const DEFAULT_PRODUCT_CODE = "100590000019"; // Mısır — sistem bu ürün seçiliyken açılır
  // izlenen GTİP kodlarının kaynağı — "kod AD" biçimi artık hiçbir yerde
  // gösterilmiyor (ürün çiplerinde GTIP_SHORT_NAMES kullanılıyor).
  const GTIP_NAMES = {
    "100590000019": "1005.90.00.00.19 MISIR",
    "110430900011": "1104.30.90.00.11 MISIR ÖZÜ",
    "151521900000": "1515.21.90.00.00 MISIR HAM YAĞ",
    "151529900000": "1515.29.90.00.00 MISIR RAFİNE YAĞ",
    "120190000000": "1201.90.00.00.00 SOYA FASULYESİ",
    "230400000000": "2304.00.00.00.00 SOYA KÜSPESİ",
    "150710900000": "1507.10.90.00.00 SOYA HAM YAĞ",
    "150790900000": "1507.90.90.00.00 SOYA RAFİNE YAĞ",
    "120600990019": "1206.00.99.00.19 AYÇEKİRDEĞİ",
    "151211910000": "1512.11.91.00.00 AYÇEKİRDEĞİ HAM YAĞ",
    "151219900011": "1512.19.90.00.11 AYÇEKİRDEĞİ RAFİNE YAĞ",
    "230630000000": "2306.30.00.00.00 AYÇEKİRDEĞİ KÜSPESİ",
  };
  // sade ürün adı — grafik, tablo ve rapordaki her yerde bu kullanılır.
  // Sıra bilinçli: aynı ana ürün (mısır/soya/ayçiçek) grubu kendi içinde
  // yan yana — ürün çipleri ve renk ataması bu sırayı takip eder.
  const GTIP_SHORT_NAMES = {
    "100590000019": "MISIR",
    "110430900011": "MISIR ÖZÜ",
    "151521900000": "MISIR HAM YAĞ",
    "151529900000": "MISIR RAFİNE YAĞ",
    "120190000000": "SOYA FASULYESİ",
    "230400000000": "SOYA KÜSPESİ",
    "150710900000": "SOYA HAM YAĞ",
    "150790900000": "SOYA RAFİNE YAĞ",
    "120600990019": "AYÇEKİRDEĞİ",
    "151211910000": "AYÇEKİRDEĞİ HAM YAĞ",
    "151219900011": "AYÇEKİRDEĞİ RAFİNE YAĞ",
    "230630000000": "AYÇEKİRDEĞİ KÜSPESİ",
  };
  const FLOW_COLOR = ["var(--series-export)", "var(--series-import)"];
  const CAT_COLORS = [
    "var(--series-export)", "var(--series-import)", "var(--cat-3)", "var(--cat-4)", "var(--cat-5)",
    "var(--cat-6)", "var(--cat-7)", "var(--cat-8)", "var(--cat-9)", "var(--cat-10)", "var(--cat-11)",
    "var(--cat-12)",
  ];

  // ---------- i18n (TR/EN/RU) — site geneli window.__registerI18nPanel'e
  // kayıtlı. Ay adları ve "İhracat/İthalat" dile göre değişir; ürün kısa
  // adları (GTIP_SHORT_NAMES) ve ülke adları (COUNTRY_NAMES_I18N, global)
  // ayrıca çevriliyor.
  let lang = "tr";
  const FLOW_LABEL_I18N = {
    tr: ["İhracat", "İthalat"],
    en: ["Export", "Import"],
    ru: ["Экспорт", "Импорт"],
  };
  const MONTH_ABBR_I18N = {
    tr: ["Oca", "Şub", "Mar", "Nis", "May", "Haz", "Tem", "Ağu", "Eyl", "Eki", "Kas", "Ara"],
    en: ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"],
    ru: ["янв", "фев", "мар", "апр", "май", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"],
  };
  const MONTH_FULL_I18N = {
    tr: ["Ocak", "Şubat", "Mart", "Nisan", "Mayıs", "Haziran", "Temmuz", "Ağustos", "Eylül", "Ekim", "Kasım", "Aralık"],
    en: ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"],
    ru: ["январь", "февраль", "март", "апрель", "май", "июнь", "июль", "август", "сентябрь", "октябрь", "ноябрь", "декабрь"],
  };
  // Ürün grupları: önce grup (MISIR/SOYA/AYÇEKİRDEĞİ) seçilir, altında o grubun
  // ürünleri açılır — 12 ürünün hepsi aynı anda listelenince ekran
  // karışıyordu (kullanıcı talebi). Bir grubun ürünleri birlikte (çoklu)
  // seçilebilir; grup değişince seçim o grubun ilk ürününe döner.
  const PRODUCT_GROUPS = [
    { key: "misir", label: { tr: "MISIR", en: "CORN", ru: "КУКУРУЗА" },
      codes: ["100590000019", "110430900011", "151521900000", "151529900000"] },
    { key: "soya", label: { tr: "SOYA", en: "SOY", ru: "СОЯ" },
      codes: ["120190000000", "230400000000", "150710900000", "150790900000"] },
    { key: "aycicek", label: { tr: "AYÇEKİRDEĞİ", en: "SUNFLOWER", ru: "ПОДСОЛНЕЧНИК" },
      codes: ["120600990019", "151211910000", "151219900011", "230630000000"] },
  ];
  function groupOfProduct(code) {
    return (PRODUCT_GROUPS.find(g => g.codes.includes(code)) || PRODUCT_GROUPS[0]).key;
  }
  const GTIP_SHORT_NAMES_I18N = {
    "100590000019": { en: "Corn", ru: "Кукуруза" },
    "110430900011": { en: "Corn Germ", ru: "Кукурузный зародыш" },
    "151521900000": { en: "Crude Corn Oil", ru: "Сырое кукурузное масло" },
    "151529900000": { en: "Refined Corn Oil", ru: "Рафинированное кукурузное масло" },
    "120190000000": { en: "Soybeans", ru: "Соевые бобы" },
    "230400000000": { en: "Soybean Meal", ru: "Соевый шрот" },
    "150710900000": { en: "Crude Soybean Oil", ru: "Сырое соевое масло" },
    "150790900000": { en: "Refined Soybean Oil", ru: "Рафинированное соевое масло" },
    "120600990019": { en: "Sunflower Seed", ru: "Семена подсолнечника" },
    "151211910000": { en: "Crude Sunflower Oil", ru: "Сырое подсолнечное масло" },
    "151219900011": { en: "Refined Sunflower Oil", ru: "Рафинированное подсолнечное масло" },
    "230630000000": { en: "Sunflower Meal", ru: "Подсолнечный шрот" },
  };
  const TUIK_STRINGS = {
    tr: {
      filterFlowLabel: "Yön", filterPeriodLabel: "Dönem", filterQuickSelectLabel: "Hızlı seçim",
      presetYtd: "Bu yıl", preset12m: "Son 12 ay", presetAll: "Tüm zamanlar",
      filterProductGroupLabel: "Ürün Grubu", filterProductLabel: "Ürün", filterCountryLabel: "Ülke", countrySearchPlaceholder: "Ülke ara ve ekle…",
      resetFiltersBtn: "Filtreleri temizle",
      breakdownTitle: "Kırılım — istediğiniz kombinasyonu seçin",
      top10Prefix: "İlk 10",
      unitPriceBadgeTitle: "Toplam değer / toplam miktar — geçerli filtrelerin ortalaması",
      tonnageBadgeTitle: "Geçerli filtrelerdeki toplam miktar",
      unitPriceBadgePrefix: "Ort. birim fiyat: ", tonnageBadgePrefix: "Toplam tonaj: ",
      trendTitle: "Zaman içinde eğilim (ton)",
      prevPeriodTitle: "Önceki dönem", nextPeriodTitle: "Sonraki dönem",
      priceChartTitle: "Birim fiyat eğilimi ($/ton)",
      detailTableTitle: "Detay tablo",
      tableSearchPlaceholder: "Tabloda ürün/ülke ara…",
      noDataFilters: "Bu filtrelerle veri yok.", noDataPeriod: "Bu dönemde veri yok.",
      tooltipTotalValue: "toplam değer", tooltipTotalQty: "toplam miktar",
      dimProduct: "Ürün", dimCountry: "Ülke", dimYear: "Yıl", dimMonth: "Ay", dimFlow: "Yön",
      kpiTotalExport: "Toplam İhracat", kpiTotalImport: "Toplam İthalat", kpiNet: "Net (İhracat − İthalat)",
      kpiTotalTonnage: "Toplam Tonaj",
      yoySuffix: "YoY",
      thRank: "#", thQty: "Toplam Miktar", thValue: "Toplam Değer", thUnitPrice: "Birim Fiyat", thShare: "Pay",
      tableCountLimited: (n, total) => `İlk ${n} satır gösteriliyor · toplam ${total.toLocaleString("tr-TR")} satır`,
      tableCountAll: n => `${n.toLocaleString("tr-TR")} satır`,
      tableTotal: v => "Toplam: " + v,
      noMatchCountry: "Eşleşen ülke yok",
      flowAll: "Tümü",
      loading: "Yükleniyor…", dataError: "Veri çekilemedi — tekrar denemek için TÜİK sekmesine tıklayın",
    },
    en: {
      filterFlowLabel: "Direction", filterPeriodLabel: "Period", filterQuickSelectLabel: "Quick select",
      presetYtd: "This year", preset12m: "Last 12 months", presetAll: "All time",
      filterProductGroupLabel: "Product Group", filterProductLabel: "Product", filterCountryLabel: "Country", countrySearchPlaceholder: "Search and add a country…",
      resetFiltersBtn: "Clear filters",
      breakdownTitle: "Breakdown — choose your combination",
      top10Prefix: "Top 10",
      unitPriceBadgeTitle: "Total value / total quantity — average for current filters",
      tonnageBadgeTitle: "Total quantity for current filters",
      unitPriceBadgePrefix: "Avg. unit price: ", tonnageBadgePrefix: "Total tonnage: ",
      trendTitle: "Trend over time (ton)",
      prevPeriodTitle: "Previous period", nextPeriodTitle: "Next period",
      priceChartTitle: "Unit price trend ($/ton)",
      detailTableTitle: "Detail table",
      tableSearchPlaceholder: "Search product/country in table…",
      noDataFilters: "No data for these filters.", noDataPeriod: "No data for this period.",
      tooltipTotalValue: "total value", tooltipTotalQty: "total quantity",
      dimProduct: "Product", dimCountry: "Country", dimYear: "Year", dimMonth: "Month", dimFlow: "Direction",
      kpiTotalExport: "Total Exports", kpiTotalImport: "Total Imports", kpiNet: "Net (Exports − Imports)",
      kpiTotalTonnage: "Total Tonnage",
      yoySuffix: "YoY",
      thRank: "#", thQty: "Total Quantity", thValue: "Total Value", thUnitPrice: "Unit Price", thShare: "Share",
      tableCountLimited: (n, total) => `Showing first ${n} rows · ${total.toLocaleString("en-US")} rows total`,
      tableCountAll: n => `${n.toLocaleString("en-US")} rows`,
      tableTotal: v => "Total: " + v,
      noMatchCountry: "No matching country",
      flowAll: "All",
      loading: "Loading…", dataError: "Failed to fetch data — click the TÜİK tab to retry",
    },
    ru: {
      filterFlowLabel: "Направление", filterPeriodLabel: "Период", filterQuickSelectLabel: "Быстрый выбор",
      presetYtd: "С начала года", preset12m: "Последние 12 месяцев", presetAll: "Всё время",
      filterProductGroupLabel: "Группа продуктов", filterProductLabel: "Продукт", filterCountryLabel: "Страна", countrySearchPlaceholder: "Поиск и добавление страны…",
      resetFiltersBtn: "Сбросить фильтры",
      breakdownTitle: "Разбивка — выберите комбинацию",
      top10Prefix: "Топ 10",
      unitPriceBadgeTitle: "Общая стоимость / общее количество — среднее по текущим фильтрам",
      tonnageBadgeTitle: "Общее количество по текущим фильтрам",
      unitPriceBadgePrefix: "Сред. цена за ед.: ", tonnageBadgePrefix: "Общий тоннаж: ",
      trendTitle: "Динамика во времени (т)",
      prevPeriodTitle: "Предыдущий период", nextPeriodTitle: "Следующий период",
      priceChartTitle: "Динамика удельной цены ($/т)",
      detailTableTitle: "Подробная таблица",
      tableSearchPlaceholder: "Поиск продукта/страны в таблице…",
      noDataFilters: "Нет данных для этих фильтров.", noDataPeriod: "Нет данных за этот период.",
      tooltipTotalValue: "общая стоимость", tooltipTotalQty: "общее количество",
      dimProduct: "Продукт", dimCountry: "Страна", dimYear: "Год", dimMonth: "Месяц", dimFlow: "Направление",
      kpiTotalExport: "Общий экспорт", kpiTotalImport: "Общий импорт", kpiNet: "Нетто (экспорт − импорт)",
      kpiTotalTonnage: "Общий тоннаж",
      yoySuffix: "г/г",
      thRank: "#", thQty: "Общее количество", thValue: "Общая стоимость", thUnitPrice: "Цена за ед.", thShare: "Доля",
      tableCountLimited: (n, total) => `Показаны первые ${n} строк · всего ${total.toLocaleString("ru-RU")} строк`,
      tableCountAll: n => `${n.toLocaleString("ru-RU")} строк`,
      tableTotal: v => "Итого: " + v,
      noMatchCountry: "Совпадающих стран нет",
      flowAll: "Все",
      loading: "Загрузка…", dataError: "Не удалось загрузить данные — нажмите вкладку TÜİK, чтобы повторить",
    },
  };
  function tt(key) { return TUIK_STRINGS[lang][key]; }
  function translateProductShort(code) {
    const base = GTIP_SHORT_NAMES[code] || code;
    if (lang === "tr") return base;
    const entry = GTIP_SHORT_NAMES_I18N[code];
    return entry ? entry[lang] : base;
  }

  // period "key" = ay çözünürlüğünde tek bir sıralanabilir tamsayı (year*12 + monthIndex0).
  function periodKey(year, month) { return year * 12 + ((month || 1) - 1); }
  function periodFromKey(key) {
    const month = (((key % 12) + 12) % 12) + 1;
    return { year: (key - (month - 1)) / 12, month };
  }
  function periodLabelShort(key) { const p = periodFromKey(key); return MONTH_ABBR_I18N[lang][p.month - 1] + " " + String(p.year).slice(2); }
  function periodLabelFull(key) { const p = periodFromKey(key); return MONTH_FULL_I18N[lang][p.month - 1] + " " + p.year; }
  function monthInputToKey(str) {
    if (!str) return null;
    const [y, m] = str.split("-").map(Number);
    return periodKey(y, m);
  }
  function keyToMonthInput(key) {
    const p = periodFromKey(key);
    return p.year + "-" + String(p.month).padStart(2, "0");
  }

  // ---------- live data ----------
  const CACHE_TTL_MS = 30 * 60 * 1000; // 30 dk — trade_stats günde bir güncelleniyor

  async function fetchAllRows() {
    const cached = window.__supaCache.get("trade", CACHE_TTL_MS);
    // Takip listesine yeni ürün eklenince (örn. Ayçiçek Küspesi) tarayıcıda
    // kalan eski veri o ürünü içermez — 30 dk beklemeden yeniden çekilir.
    if (cached && Object.keys(GTIP_NAMES).every(code => cached.rows.some(r => r[2] === code))) return cached;

    const headers = { apikey: cfg.SUPABASE_ANON_KEY, Authorization: `Bearer ${cfg.SUPABASE_ANON_KEY}` };
    // Sayfalar PARALEL çekiliyor (fetchAllPagesParallel) — önceden 1000'erlik
    // sayfalar art arda bekleniyordu; TÜİK'in ~35 bin satırı bu yüzden
    // 10-25 sn sürüyordu (canlıda ölçüldü).
    const rows = await fetchAllPagesParallel(
      `${cfg.SUPABASE_URL}/rest/v1/trade_stats?select=period_year,period_month,flow,gtip_code,country_code,country_name,value_usd,weight_kg&order=id.asc`,
      headers
    );
    const result = {
      rows: rows.map(r => [
        r.period_year,
        r.flow === "import" ? 1 : 0,
        r.gtip_code,
        r.country_code,
        r.country_name || "Bilinmiyor",
        r.value_usd,
        r.weight_kg,
        r.period_month,
      ]),
    };
    window.__supaCache.set("trade", result);
    return result;
  }

  // ---------- theme (works immediately, doesn't need data) ----------
  document.getElementById("theme-toggle").addEventListener("click", () => {
    const root = document.documentElement;
    const current = root.getAttribute("data-theme");
    const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
    const next = current === "dark" ? "light" : current === "light" ? (prefersDark ? "dark" : "light") : (prefersDark ? "light" : "dark");
    root.setAttribute("data-theme", next);
  });

  function init(RAW) {
    lang = window.__appLang || "tr"; // fetch sırasında dil değişmiş olabilir — ilk render'dan itibaren doğru olsun

    const countryNames = {};
    RAW.forEach(r => { if (!countryNames[r[3]]) countryNames[r[3]] = r[4]; });
    const allCountries = Object.keys(countryNames).sort((a, b) => countryNames[a].localeCompare(countryNames[b], "tr"));
    const allProducts = Object.keys(GTIP_NAMES);

    const allPeriodKeys = [...new Set(RAW.map(r => periodKey(r[0], r[7])))].sort((a, b) => a - b);
    const minPeriodKey = allPeriodKeys[0];
    const maxPeriodKey = allPeriodKeys[allPeriodKeys.length - 1];
    // varsayılan: filtre konmamışsa yıl başından (Ocak) bugüne kadarki veri
    const ytdStartKey = periodKey(periodFromKey(maxPeriodKey).year, 1);

    const state = {
      flow: "1", // kullanıcının isteği: sayfa her açıldığında sabit olarak İthalat + Mısır işaretli gelsin
      periodStart: ytdStartKey,
      periodEnd: maxPeriodKey,
      products: new Set([DEFAULT_PRODUCT_CODE]),
      productGroup: groupOfProduct(DEFAULT_PRODUCT_CODE),
      countries: new Set(),
      groupDims: new Set(["product", "country"]),
      tableSort: { key: "kg", dir: "desc" },
      tableSearch: "",
    };

    const DIMENSIONS = {
      product: { get label() { return tt("dimProduct"); }, get: r => r[2], display: v => translateProductShort(v) },
      country: { get label() { return tt("dimCountry"); }, get: r => r[3], display: v => translateCountryName(countryNames[v] || v, lang) },
      year: { get label() { return tt("dimYear"); }, get: r => r[0], display: v => String(v) },
      month: { get label() { return tt("dimMonth"); }, get: r => periodKey(r[0], r[7]), display: v => periodLabelFull(v) },
      flow: { get label() { return tt("dimFlow"); }, get: r => r[1], display: v => FLOW_LABEL_I18N[lang][v] },
    };
    const DIM_ORDER = ["product", "country", "year", "month", "flow"];

    function fmtUsd(v) {
      if (v == null || isNaN(v)) return "—";
      const a = Math.abs(v);
      if (a >= 1e9) return "$" + (v / 1e9).toFixed(2) + "B";
      if (a >= 1e6) return "$" + (v / 1e6).toFixed(1) + "M";
      if (a >= 1e3) return "$" + (v / 1e3).toFixed(1) + "K";
      return "$" + v.toFixed(0);
    }
    function fmtUsdFull(v) {
      if (v == null || isNaN(v)) return "—";
      return "$" + Math.round(v).toLocaleString("tr-TR");
    }
    function fmtKg(v) {
      if (v == null || isNaN(v)) return "—";
      const ton = v / 1000;
      const a = Math.abs(ton);
      if (a >= 1e6) return (ton / 1e6).toFixed(2) + "M ton";
      if (a >= 1e3) return (ton / 1e3).toFixed(1) + "K ton";
      if (a >= 1) return ton.toFixed(1) + " ton";
      return (Math.round(v) || 0) + " kg";
    }
    // birim fiyat = toplam değer / toplam miktar ($/ton)
    function fmtUnitPrice(v) {
      if (v == null || isNaN(v)) return "—";
      return "$" + v.toLocaleString("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + "/ton";
    }

    // ---------- filtering ----------
    // tüm kartlar (KPI, grafikler, tablo) aynı Dönem filtresine göre çalışır —
    // "neye göre veri alıyorsun" belirsizliği kalmasın diye tek bir kaynak.
    function filteredRows() {
      return RAW.filter(r => {
        if (state.flow !== "all" && String(r[1]) !== state.flow) return false;
        const key = periodKey(r[0], r[7]);
        if (key < state.periodStart || key > state.periodEnd) return false;
        if (state.products.size && !state.products.has(r[2])) return false;
        if (state.countries.size && !state.countries.has(r[3])) return false;
        return true;
      });
    }

    function computeGroups(rows, dims) {
      const map = new Map();
      for (const r of rows) {
        const parts = dims.map(d => DIMENSIONS[d].get(r));
        const key = parts.join("§");
        let entry = map.get(key);
        if (!entry) { entry = { parts, usd: 0, kg: 0, n: 0 }; map.set(key, entry); }
        entry.usd += r[5] || 0;
        entry.kg += r[6] || 0;
        entry.n++;
      }
      return [...map.values()];
    }

    // ---------- KPIs ----------
    function periodRangeLabel() {
      return state.periodStart === state.periodEnd
        ? periodLabelFull(state.periodStart)
        : periodLabelShort(state.periodStart) + " – " + periodLabelShort(state.periodEnd);
    }

    function renderKpis() {
      const rows = filteredRows();
      const exp = rows.filter(r => r[1] === 0).reduce((s, r) => s + (r[5] || 0), 0);
      const imp = rows.filter(r => r[1] === 1).reduce((s, r) => s + (r[5] || 0), 0);
      const kg = rows.reduce((s, r) => s + (r[6] || 0), 0);
      const net = exp - imp;

      // aynı uzunlukta bir önceki dönemle (12 ay öncesiyle) kıyasla
      const prevStart = state.periodStart - 12, prevEnd = state.periodEnd - 12;
      const prevRows = RAW.filter(r => {
        const key = periodKey(r[0], r[7]);
        if (key < prevStart || key > prevEnd) return false;
        if (state.flow !== "all" && String(r[1]) !== state.flow) return false;
        if (state.products.size && !state.products.has(r[2])) return false;
        if (state.countries.size && !state.countries.has(r[3])) return false;
        return true;
      });
      const prevExp = prevRows.filter(r => r[1] === 0).reduce((s, r) => s + (r[5] || 0), 0);
      const prevImp = prevRows.filter(r => r[1] === 1).reduce((s, r) => s + (r[5] || 0), 0);
      const yoyExp = prevExp ? ((exp - prevExp) / prevExp) * 100 : null;
      const yoyImp = prevImp ? ((imp - prevImp) / prevImp) * 100 : null;

      const rangeLabel = " (" + periodRangeLabel() + ")";

      const tiles = [
        { label: tt("kpiTotalExport") + rangeLabel, value: fmtUsd(exp), delta: yoyExp },
        { label: tt("kpiTotalImport") + rangeLabel, value: fmtUsd(imp), delta: yoyImp },
        { label: tt("kpiNet"), value: (net >= 0 ? "+" : "") + fmtUsd(net), delta: null },
        { label: tt("kpiTotalTonnage"), value: fmtKg(kg), delta: null },
      ];

      const container = document.getElementById("kpi-row");
      container.textContent = "";
      for (const t of tiles) {
        const tile = document.createElement("div");
        tile.className = "stat-tile";
        const label = document.createElement("div");
        label.className = "label"; label.textContent = t.label;
        const value = document.createElement("div");
        value.className = "value num"; value.textContent = t.value;
        tile.appendChild(label); tile.appendChild(value);
        if (t.delta != null) {
          const d = document.createElement("div");
          const dir = t.delta > 0.05 ? "up" : t.delta < -0.05 ? "down" : "flat";
          d.className = "delta " + dir;
          d.textContent = (t.delta >= 0 ? "▲ " : "▼ ") + Math.abs(t.delta).toFixed(1) + "% " + tt("yoySuffix");
          tile.appendChild(d);
        }
        container.appendChild(tile);
      }
    }

    // ---------- filter controls ----------
    function setPeriodInputs() {
      document.getElementById("period-start").value = keyToMonthInput(state.periodStart);
      document.getElementById("period-end").value = keyToMonthInput(state.periodEnd);
    }

    function setPeriod(startKey, endKey, presetName) {
      if (startKey > endKey) { const t = startKey; startKey = endKey; endKey = t; }
      state.periodStart = Math.max(minPeriodKey, startKey);
      state.periodEnd = Math.min(maxPeriodKey, endKey);
      setPeriodInputs();
      document.querySelectorAll("#period-presets .seg").forEach(b => b.classList.toggle("active", b.dataset.preset === presetName));
      renderAll();
    }

    function buildPeriodControls() {
      const startInput = document.getElementById("period-start");
      const endInput = document.getElementById("period-end");
      startInput.min = endInput.min = keyToMonthInput(minPeriodKey);
      startInput.max = endInput.max = keyToMonthInput(maxPeriodKey);
      setPeriodInputs();

      const onManualChange = () => {
        const s = monthInputToKey(startInput.value) ?? state.periodStart;
        const e = monthInputToKey(endInput.value) ?? state.periodEnd;
        document.querySelectorAll("#period-presets .seg").forEach(b => b.classList.remove("active"));
        setPeriod(s, e, null);
      };
      startInput.addEventListener("change", onManualChange);
      endInput.addEventListener("change", onManualChange);

      document.querySelectorAll("#period-presets .seg").forEach(btn => {
        btn.addEventListener("click", () => {
          const preset = btn.dataset.preset;
          if (preset === "ytd") setPeriod(ytdStartKey, maxPeriodKey, "ytd");
          else if (preset === "12m") setPeriod(maxPeriodKey - 11, maxPeriodKey, "12m");
          else if (preset === "all") setPeriod(minPeriodKey, maxPeriodKey, "all");
        });
      });
    }

    function buildFlowFilter() {
      const wrap = document.getElementById("flow-filter");
      wrap.querySelectorAll(".seg").forEach(btn => {
        btn.addEventListener("click", () => {
          state.flow = btn.dataset.value;
          wrap.querySelectorAll(".seg").forEach(b => b.classList.toggle("active", b === btn));
          renderAll();
        });
      });
    }

    function buildProductChips() {
      const groupWrap = document.getElementById("product-group-chips");
      // Eski (önbellekte kalmış) sayfada grup satırı yoksa çökme: tüm ürünleri listele.
      const groupCodes = groupWrap
        ? (PRODUCT_GROUPS.find(g => g.key === state.productGroup) || PRODUCT_GROUPS[0]).codes
        : allProducts;
      if (groupWrap) groupWrap.textContent = "";
      if (groupWrap) PRODUCT_GROUPS.forEach(g => {
        const chip = document.createElement("button");
        chip.className = "chip" + (g.key === state.productGroup ? " active" : "");
        chip.type = "button";
        chip.setAttribute("aria-pressed", String(g.key === state.productGroup));
        chip.textContent = g.label[lang] || g.label.tr;
        chip.addEventListener("click", () => {
          if (g.key === state.productGroup) return;
          state.productGroup = g.key;
          state.products = new Set([g.codes[0]]);
          buildProductChips();
          renderAll();
        });
        groupWrap.appendChild(chip);
      });
      const wrap = document.getElementById("product-chips");
      wrap.textContent = "";
      allProducts.forEach((code, i) => {
        if (!groupCodes.includes(code)) return;
        const chip = document.createElement("button");
        chip.className = "chip" + (state.products.has(code) ? " active" : "");
        chip.type = "button";
        const sw = document.createElement("span");
        sw.className = "swatch";
        sw.style.background = CAT_COLORS[i % CAT_COLORS.length];
        chip.appendChild(sw);
        chip.appendChild(document.createTextNode(translateProductShort(code)));
        chip.addEventListener("click", () => {
          // en az 1 ürün seçili kalmalı — hepsi kaldırılırsa state.products
          // boş Set'e düşüyor ve filteredRows/trendProducts bunu "filtre
          // yok, HEPSİNİ göster" olarak yorumluyor (bkz. filteredRows):
          // kullanıcı "tek ürüne dönüyorum" derken son çipi de kapatınca
          // rapor aniden 11 ürünün toplamına sıçrıyordu — "rapora şaşırma"
          // şikayetinin kök nedeni buydu.
          if (state.products.has(code)) {
            if (state.products.size > 1) state.products.delete(code);
          } else {
            state.products.add(code);
          }
          buildProductChips();
          renderAll();
        });
        wrap.appendChild(chip);
      });
    }

    function renderCountrySelected() {
      const wrap = document.getElementById("country-selected");
      wrap.textContent = "";
      [...state.countries].sort((a, b) => (countryNames[a] || "").localeCompare(countryNames[b] || "", "tr")).forEach(code => {
        const chip = document.createElement("button");
        chip.className = "chip active";
        chip.type = "button";
        chip.appendChild(document.createTextNode(translateCountryName(countryNames[code] || code, lang)));
        const x = document.createElement("span");
        x.className = "x"; x.textContent = " ✕";
        chip.appendChild(x);
        chip.addEventListener("click", () => { state.countries.delete(code); renderAll(); });
        wrap.appendChild(chip);
      });
    }

    function buildCountrySearch() {
      const input = document.getElementById("country-search");
      const box = document.getElementById("country-suggestions");
      let activeIndex = -1;
      let currentMatches = [];

      function closeSuggestions() {
        box.classList.remove("open");
        box.textContent = "";
        activeIndex = -1;
        currentMatches = [];
      }

      function pick(code) {
        state.countries.add(code);
        input.value = "";
        closeSuggestions();
        renderAll();
        input.focus();
      }

      function renderSuggestions() {
        const q = input.value.trim().toLowerCase();
        box.textContent = "";
        if (!q) { closeSuggestions(); return; }
        currentMatches = allCountries
          .filter(c => !state.countries.has(c) && translateCountryName(countryNames[c], lang).toLowerCase().includes(q))
          .slice(0, 30);
        if (!currentMatches.length) {
          const empty = document.createElement("div");
          empty.className = "empty";
          empty.textContent = tt("noMatchCountry");
          box.appendChild(empty);
          box.classList.add("open");
          activeIndex = -1;
          return;
        }
        currentMatches.forEach((code, i) => {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.textContent = translateCountryName(countryNames[code], lang);
          if (i === activeIndex) btn.classList.add("active-option");
          btn.addEventListener("mousedown", evt => { evt.preventDefault(); pick(code); });
          box.appendChild(btn);
        });
        box.classList.add("open");
      }

      input.addEventListener("input", () => { activeIndex = -1; renderSuggestions(); });
      input.addEventListener("focus", () => { if (input.value.trim()) renderSuggestions(); });
      input.addEventListener("blur", () => { closeSuggestions(); });
      input.addEventListener("keydown", evt => {
        if (!currentMatches.length) return;
        if (evt.key === "ArrowDown") { evt.preventDefault(); activeIndex = Math.min(currentMatches.length - 1, activeIndex + 1); renderSuggestions(); }
        else if (evt.key === "ArrowUp") { evt.preventDefault(); activeIndex = Math.max(0, activeIndex - 1); renderSuggestions(); }
        else if (evt.key === "Enter") { evt.preventDefault(); pick(currentMatches[activeIndex >= 0 ? activeIndex : 0]); }
        else if (evt.key === "Escape") { closeSuggestions(); }
      });
    }

    function buildGroupControls() {
      const wrap = document.getElementById("group-controls");
      wrap.textContent = "";
      DIM_ORDER.forEach(dim => {
        const btn = document.createElement("button");
        btn.className = "dim-toggle" + (state.groupDims.has(dim) ? " active" : "");
        btn.type = "button";
        btn.textContent = DIMENSIONS[dim].label;
        btn.addEventListener("click", () => {
          if (state.groupDims.has(dim)) state.groupDims.delete(dim); else state.groupDims.add(dim);
          btn.classList.toggle("active");
          renderAll();
        });
        wrap.appendChild(btn);
      });
    }

    document.getElementById("reset-filters").addEventListener("click", () => {
      state.flow = "1";
      state.products = new Set([DEFAULT_PRODUCT_CODE]); state.countries.clear();
      state.productGroup = groupOfProduct(DEFAULT_PRODUCT_CODE);
      document.querySelectorAll("#flow-filter .seg").forEach(b => b.classList.toggle("active", b.dataset.value === "1"));
      buildProductChips();
      document.getElementById("country-search").value = "";
      setPeriod(ytdStartKey, maxPeriodKey, "ytd");
    });

    // ---------- tooltip ----------
    function makeTooltip() {
      let el = document.querySelector(".tooltip");
      if (!el) { el = document.createElement("div"); el.className = "tooltip"; document.body.appendChild(el); }
      return el;
    }
    function showTooltip(evt, node) {
      const tip = makeTooltip();
      tip.textContent = ""; tip.appendChild(node);
      tip.style.opacity = "1";
      let x = evt.clientX + 14, y = evt.clientY + 14;
      tip.style.left = x + "px"; tip.style.top = y + "px";
      const rect = tip.getBoundingClientRect();
      if (rect.right > window.innerWidth) tip.style.left = (evt.clientX - rect.width - 14) + "px";
      if (rect.bottom > window.innerHeight) tip.style.top = (evt.clientY - rect.height - 14) + "px";
    }
    function hideTooltip() { const t = document.querySelector(".tooltip"); if (t) t.style.opacity = "0"; }

    // ---------- top-N bar chart ----------
    function renderTopChart() {
      const rows = filteredRows();
      const dims = [...state.groupDims].length ? [...state.groupDims] : ["product"];
      const groups = computeGroups(rows, dims).sort((a, b) => b.usd - a.usd).slice(0, 10);

      document.getElementById("top-chart-title").textContent =
        tt("top10Prefix") + " — " + dims.map(d => DIMENSIONS[d].label).join(" × ") + " (" + periodRangeLabel() + ")";

      const svg = document.getElementById("top-chart");
      svg.textContent = "";
      if (!groups.length) {
        svg.setAttribute("viewBox", "0 0 520 60");
        const t = document.createElementNS("http://www.w3.org/2000/svg", "text");
        t.setAttribute("x", 10); t.setAttribute("y", 30); t.setAttribute("class", "axis-label");
        t.textContent = tt("noDataFilters");
        svg.appendChild(t);
        return;
      }

      const twoLine = dims.length > 1;
      const rowH = twoLine ? 38 : 28, gap = 4, padL = 220, padR = 64, padTop = 6;
      const barH = 20;
      const width = 590;
      const height = groups.length * (rowH + gap) + padTop;
      svg.setAttribute("viewBox", "0 0 " + width + " " + height);

      const maxVal = Math.max(...groups.map(g => g.usd), 1);
      const barMax = width - padL - padR;

      function truncate(s, n) { return s.length > n ? s.slice(0, n - 2) + "…" : s; }

      groups.forEach((g, i) => {
        const y = padTop + i * (rowH + gap);
        const barW = Math.max(3, (g.usd / maxVal) * barMax);
        const parts = g.parts.map((p, j) => DIMENSIONS[dims[j]].display(p));
        const label = parts.join(" · ");

        if (twoLine) {
          // primary dimension (e.g. Ürün) on its own line, the rest (e.g. Ülke) below it —
          // a single truncated "Ürün · Ülke" string was hiding the second dimension entirely
          // whenever the first one alone was already long.
          const line1 = document.createElementNS("http://www.w3.org/2000/svg", "text");
          line1.setAttribute("x", padL - 10); line1.setAttribute("y", y + rowH / 2 - 5);
          line1.setAttribute("text-anchor", "end"); line1.setAttribute("class", "bar-label");
          line1.textContent = truncate(parts[0], 30);
          svg.appendChild(line1);

          const line2 = document.createElementNS("http://www.w3.org/2000/svg", "text");
          line2.setAttribute("x", padL - 10); line2.setAttribute("y", y + rowH / 2 + 10);
          line2.setAttribute("text-anchor", "end"); line2.setAttribute("class", "axis-label");
          line2.textContent = truncate(parts.slice(1).join(" · "), 30);
          svg.appendChild(line2);
        } else {
          const labelT = document.createElementNS("http://www.w3.org/2000/svg", "text");
          labelT.setAttribute("x", padL - 10); labelT.setAttribute("y", y + rowH / 2 + 4);
          labelT.setAttribute("text-anchor", "end"); labelT.setAttribute("class", "bar-label");
          labelT.textContent = truncate(label, 32);
          svg.appendChild(labelT);
        }

        const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
        rect.setAttribute("x", padL); rect.setAttribute("y", y + (rowH - barH) / 2);
        rect.setAttribute("width", barW); rect.setAttribute("height", barH);
        rect.setAttribute("rx", 4); rect.setAttribute("fill", "var(--series-export)");
        rect.style.cursor = "pointer";
        rect.tabIndex = 0;
        const showFn = (evt) => {
          const wrap = document.createElement("div");
          const ttl = document.createElement("div"); ttl.className = "ttl"; ttl.textContent = label;
          wrap.appendChild(ttl);
          const row1 = document.createElement("div"); row1.className = "row";
          const v1 = document.createElement("span"); v1.className = "val"; v1.textContent = fmtUsdFull(g.usd);
          row1.appendChild(v1); row1.appendChild(document.createTextNode(" " + tt("tooltipTotalValue")));
          wrap.appendChild(row1);
          const row2 = document.createElement("div"); row2.className = "row";
          const v2 = document.createElement("span"); v2.className = "val"; v2.textContent = fmtKg(g.kg);
          row2.appendChild(v2); row2.appendChild(document.createTextNode(" " + tt("tooltipTotalQty")));
          wrap.appendChild(row2);
          showTooltip(evt, wrap);
        };
        rect.addEventListener("pointermove", showFn);
        rect.addEventListener("focus", showFn);
        rect.addEventListener("pointerleave", hideTooltip);
        rect.addEventListener("blur", hideTooltip);
        svg.appendChild(rect);

        const valT = document.createElementNS("http://www.w3.org/2000/svg", "text");
        valT.setAttribute("x", padL + barW + 8); valT.setAttribute("y", y + rowH / 2 + 4);
        valT.setAttribute("class", "bar-value");
        valT.textContent = fmtUsd(g.usd);
        svg.appendChild(valT);
      });
    }

    // ---------- month trend charts (value + unit price) — driven by the Dönem filter ----------
    // No separate chart-only zoom/pan math anymore: the visible window is exactly
    // [state.periodStart, state.periodEnd], the same range the KPIs/table use, so
    // "what basis is this data on" always has one visible, unambiguous answer.
    // Panning moves that shared range; ◀ ▶ shift it by its own width.
    const TREND_W = 560, TREND_H = 170, TREND_PADL = 60, TREND_PADR = 16, TREND_PADT = 10, TREND_PADB = 24;

    function trendPeriods() {
      const periods = [];
      for (let k = state.periodStart; k <= state.periodEnd; k++) periods.push(k);
      return periods;
    }

    function updateTrendNav() {
      document.getElementById("trend-range-label").textContent = periodRangeLabel();
      const span = state.periodEnd - state.periodStart;
      document.getElementById("trend-prev").disabled = state.periodStart - span - 1 < minPeriodKey;
      document.getElementById("trend-next").disabled = state.periodEnd + span + 1 > maxPeriodKey;
    }

    function panTrend(direction) {
      const span = state.periodEnd - state.periodStart;
      const shift = (span + 1) * direction;
      let newStart = state.periodStart + shift;
      let newEnd = state.periodEnd + shift;
      if (newStart < minPeriodKey) { newStart = minPeriodKey; newEnd = newStart + span; }
      if (newEnd > maxPeriodKey) { newEnd = maxPeriodKey; newStart = newEnd - span; }
      setPeriod(newStart, newEnd, null);
    }

    // ortak eksen/gridline/hover-crosshair çizici — değer ve birim fiyat grafikleri
    // aynı ay eksenini paylaştığı için tek bir çizici fonksiyon kullanılıyor.
    function drawSeriesChart(svgId, periods, series, valueFmt, tooltipTitle) {
      const svg = document.getElementById(svgId);
      svg.textContent = "";
      svg.setAttribute("viewBox", "0 0 " + TREND_W + " " + TREND_H);
      if (periods.length < 1) {
        const t = document.createElementNS("http://www.w3.org/2000/svg", "text");
        t.setAttribute("x", TREND_PADL); t.setAttribute("y", TREND_H / 2); t.setAttribute("class", "axis-label");
        t.textContent = tt("noDataPeriod");
        svg.appendChild(t);
        return;
      }

      // tek aylık bir aralıkta çizgi çizilemez (bölme hatasına yol açar) — nokta ortalanır.
      const xStep = periods.length > 1 ? (TREND_W - TREND_PADL - TREND_PADR) / (periods.length - 1) : 0;
      const xScale = i => periods.length > 1 ? TREND_PADL + i * xStep : (TREND_PADL + (TREND_W - TREND_PADR)) / 2;
      const maxVal = Math.max(1, ...series.map(s => Math.max(0, ...periods.map(k => s.totals.get(k) || 0))));
      const yScale = v => TREND_H - TREND_PADB - (v / maxVal) * (TREND_H - TREND_PADB - TREND_PADT);

      for (let g = 0; g <= 3; g++) {
        const y = TREND_PADT + (g * (TREND_H - TREND_PADB - TREND_PADT)) / 3;
        const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
        line.setAttribute("class", "gridline");
        line.setAttribute("x1", TREND_PADL); line.setAttribute("x2", TREND_W - TREND_PADR);
        line.setAttribute("y1", y); line.setAttribute("y2", y);
        svg.appendChild(line);
        const t = document.createElementNS("http://www.w3.org/2000/svg", "text");
        t.setAttribute("x", TREND_PADL - 8); t.setAttribute("y", y + 3);
        t.setAttribute("text-anchor", "end"); t.setAttribute("class", "axis-label");
        t.textContent = valueFmt(maxVal - (g * maxVal) / 3);
        svg.appendChild(t);
      }

      // etiketler asla üst üste binmesin diye piksel cinsinden minimum aralık uygulanır
      const minLabelGap = 34;
      const tickEvery = Math.max(1, Math.ceil((minLabelGap) / Math.max(xStep, 1)));
      periods.forEach((key, i) => {
        const isLast = i === periods.length - 1;
        if (i % tickEvery !== 0 && !isLast) return;
        if (isLast && periods.length > 1 && (periods.length - 1) % tickEvery !== 0) {
          const prevShown = Math.floor((periods.length - 1) / tickEvery) * tickEvery;
          if ((periods.length - 1 - prevShown) * xStep < minLabelGap) return;
        }
        const t = document.createElementNS("http://www.w3.org/2000/svg", "text");
        t.setAttribute("x", xScale(i)); t.setAttribute("y", TREND_H - 6);
        t.setAttribute("text-anchor", "middle"); t.setAttribute("class", "axis-label");
        t.textContent = periodLabelShort(key);
        svg.appendChild(t);
      });

      const hoverLine = document.createElementNS("http://www.w3.org/2000/svg", "line");
      hoverLine.setAttribute("class", "baseline");
      hoverLine.setAttribute("y1", TREND_PADT); hoverLine.setAttribute("y2", TREND_H - TREND_PADB);
      hoverLine.style.opacity = "0";
      svg.appendChild(hoverLine);

      series.forEach(s => {
        const pts = periods.map((k, i) => [xScale(i), yScale(s.totals.get(k) || 0)]);
        if (pts.length === 1) {
          const dot = document.createElementNS("http://www.w3.org/2000/svg", "circle");
          dot.setAttribute("cx", pts[0][0]); dot.setAttribute("cy", pts[0][1]); dot.setAttribute("r", "4");
          dot.setAttribute("fill", s.color);
          if (s.skey) { dot.setAttribute("class", "series-line"); dot.dataset.skey = s.skey; }
          svg.appendChild(dot);
          return;
        }
        const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
        path.setAttribute("d", pts.map((p, i) => (i === 0 ? "M" : "L") + p[0] + "," + p[1]).join(" "));
        path.setAttribute("stroke", s.color); path.setAttribute("stroke-width", "2");
        path.setAttribute("fill", "none"); path.setAttribute("stroke-linejoin", "round"); path.setAttribute("stroke-linecap", "round");
        if (s.dashed) path.setAttribute("stroke-dasharray", "5,4");
        path.setAttribute("class", "series-line");
        if (s.skey) path.dataset.skey = s.skey;
        svg.appendChild(path);
      });

      const hitLayer = document.createElementNS("http://www.w3.org/2000/svg", "g");
      periods.forEach((key, i) => {
        const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
        const hitW = Math.max(xStep, 6);
        rect.setAttribute("x", xScale(i) - hitW / 2); rect.setAttribute("y", TREND_PADT);
        rect.setAttribute("width", hitW); rect.setAttribute("height", TREND_H - TREND_PADB - TREND_PADT);
        rect.setAttribute("fill", "transparent"); rect.style.cursor = "pointer";
        rect.tabIndex = 0;
        const showFn = evt => {
          hoverLine.setAttribute("x1", xScale(i)); hoverLine.setAttribute("x2", xScale(i));
          hoverLine.style.opacity = "1";
          const wrap = document.createElement("div");
          const ttl = document.createElement("div"); ttl.className = "ttl"; ttl.textContent = tooltipTitle(key);
          wrap.appendChild(ttl);
          series.forEach(s => {
            const val = s.totals.get(key);
            if (val == null) return;
            const row = document.createElement("div"); row.className = "row";
            const keyLine = document.createElement("span"); keyLine.className = "key-line" + (s.dashed ? " dashed" : ""); keyLine.style.background = s.dashed ? "" : s.color; keyLine.style.borderColor = s.color;
            const v = document.createElement("span"); v.className = "val"; v.textContent = s.fullFmt(val);
            row.appendChild(keyLine); row.appendChild(v); row.appendChild(document.createTextNode(" " + s.label));
            wrap.appendChild(row);
          });
          showTooltip(evt, wrap);
        };
        rect.addEventListener("pointermove", showFn);
        rect.addEventListener("focus", showFn);
        rect.addEventListener("pointerleave", () => { hoverLine.style.opacity = "0"; hideTooltip(); });
        rect.addEventListener("blur", () => { hoverLine.style.opacity = "0"; hideTooltip(); });
        hitLayer.appendChild(rect);
      });
      svg.appendChild(hitLayer);
    }

    // ürün bazlı: her seçili GTİP kendi çizgisi — seçilmeyenler grafikten
    // çıkar, hiçbiri seçilmemişse (varsayılan) hepsi ayrı ayrı gösterilir.
    // Renkler ürün çiplerindeki renklerle birebir aynı (CAT_COLORS, aynı sıra).
    function trendProducts() {
      return allProducts.filter(code => !state.products.size || state.products.has(code));
    }
    function productColor(code) {
      return CAT_COLORS[allProducts.indexOf(code) % CAT_COLORS.length];
    }

    // her ürün × yön kombinasyonu kendi çizgisi: renk = ürün (çiplerle aynı),
    // çizgi stili = yön (düz = ihracat, kesikli = ithalat) — böylece ithalat
    // ve ihracat aynı anda, birbirinden ayırt edilerek görülebiliyor. Yön
    // filtresi tek bir yöne daraltılmışsa o tek çizgi düz çizilir.
    function trendFlows() {
      return state.flow === "all" ? [0, 1] : [Number(state.flow)];
    }

    function renderTrendChart() {
      updateTrendNav();
      const rows = filteredRows();
      const products = trendProducts();
      const flows = trendFlows();
      const showFlowSuffix = flows.length > 1;

      const legend = document.getElementById("trend-legend");
      legend.textContent = "";
      products.forEach(code => {
        flows.forEach(f => {
          const key = document.createElement("span"); key.className = "key"; key.dataset.skey = code + "::" + f;
          const sw = document.createElement("span"); sw.className = "swatch-line" + (f === 1 ? " dashed" : "");
          if (f === 1) sw.style.borderColor = productColor(code); else sw.style.background = productColor(code);
          key.appendChild(sw);
          key.appendChild(document.createTextNode(translateProductShort(code) + (showFlowSuffix ? " · " + FLOW_LABEL_I18N[lang][f] : "")));
          legend.appendChild(key);
        });
      });

      const periods = trendPeriods();
      const usdTotals = products.map(code => flows.map(f => {
        const m = new Map();
        rows.filter(r => r[2] === code && r[1] === f).forEach(r => {
          const key = periodKey(r[0], r[7]);
          m.set(key, (m.get(key) || 0) + (r[5] || 0));
        });
        return m;
      }));
      const kgTotals = products.map(code => flows.map(f => {
        const m = new Map();
        rows.filter(r => r[2] === code && r[1] === f).forEach(r => { const k = periodKey(r[0], r[7]); m.set(k, (m.get(k) || 0) + (r[6] || 0)); });
        return m;
      }));

      // üstteki grafik tonaj gösterir — toplam değer ($) zaten detay tabloda ve
      // alttaki birim fiyat grafiğinde var, burada tekrarlamak yerine miktarı gösteriyoruz.
      const tonnageSeries = [];
      products.forEach((code, pi) => flows.forEach((f, fi) => {
        tonnageSeries.push({
          totals: kgTotals[pi][fi], color: productColor(code), dashed: f === 1, skey: code + "::" + f,
          label: translateProductShort(code) + (showFlowSuffix ? " · " + FLOW_LABEL_I18N[lang][f] : ""), fullFmt: fmtKg,
        });
      }));
      drawSeriesChart("trend-chart", periods, tonnageSeries, fmtKg, key => periodLabelFull(key));

      const priceSeries = [];
      products.forEach((code, pi) => flows.forEach((f, fi) => {
        const m = new Map();
        periods.forEach(k => {
          const kg = kgTotals[pi][fi].get(k);
          if (kg) m.set(k, (usdTotals[pi][fi].get(k) / kg) * 1000);
        });
        priceSeries.push({
          totals: m, color: productColor(code), dashed: f === 1, skey: code + "::" + f,
          label: translateProductShort(code) + (showFlowSuffix ? " · " + FLOW_LABEL_I18N[lang][f] : ""), fullFmt: fmtUnitPrice,
        });
      }));
      drawSeriesChart("price-chart", periods, priceSeries, v => "$" + Math.round(v), key => periodLabelFull(key));
    }

    function setupTrendNav() {
      document.getElementById("trend-prev").addEventListener("click", () => panTrend(-1));
      document.getElementById("trend-next").addEventListener("click", () => panTrend(1));
    }

    // legend'daki bir seriye gelince ilgili çizgiyi öne çıkarıp diğerlerini
    // soldurur — çok çizgili grafiklerde tek bir seriyi takip etmeyi kolaylaştırır.
    function setupTrendHighlight() {
      function apply(skey) {
        document.querySelectorAll(".legend .key").forEach(k => k.classList.toggle("dim", k.dataset.skey !== skey));
        document.querySelectorAll("svg.chart .series-line").forEach(el => {
          const match = el.dataset.skey === skey;
          el.classList.toggle("dim", !match);
          el.classList.toggle("focus", match);
        });
      }
      function clear() {
        document.querySelectorAll(".legend .key, svg.chart .series-line").forEach(el => el.classList.remove("dim", "focus"));
      }
      const legend = document.getElementById("trend-legend");
      legend.addEventListener("pointerover", e => {
        const key = e.target.closest(".key");
        if (key && key.dataset.skey) apply(key.dataset.skey);
      });
      legend.addEventListener("pointerout", e => { if (e.target.closest(".key")) clear(); });
    }

    // ---------- pivot table ----------
    function renderTable() {
      const rows = filteredRows();
      const dims = [...state.groupDims];
      let groups = computeGroups(rows, dims);
      const total = groups.reduce((s, g) => s + g.usd, 0) || 1;
      // standart birim fiyat: bu satırın toplam değeri / toplam miktarı (satırlar arası ortalama değil)
      groups.forEach(g => { g.unitPrice = g.kg ? (g.usd / g.kg) * 1000 : null; });

      if (state.tableSearch) {
        const q = state.tableSearch.toLowerCase();
        groups = groups.filter(g => dims.some((d, i) => DIMENSIONS[d].display(g.parts[i]).toLowerCase().includes(q)));
      }

      const sortKey = state.tableSort.key, sortDir = state.tableSort.dir;
      groups.sort((a, b) => {
        let av, bv;
        if (sortKey === "usd" || sortKey === "kg" || sortKey === "n" || sortKey === "unitPrice") {
          av = a[sortKey] ?? -Infinity; bv = b[sortKey] ?? -Infinity;
        }
        else { const di = dims.indexOf(sortKey); av = DIMENSIONS[dims[di]].display(a.parts[di]); bv = DIMENSIONS[dims[di]].display(b.parts[di]); }
        if (typeof av === "string") return sortDir === "asc" ? av.localeCompare(bv, "tr") : bv.localeCompare(av, "tr");
        return sortDir === "asc" ? av - bv : bv - av;
      });

      const thead = document.getElementById("pivot-thead");
      thead.textContent = "";
      const cols = [{ key: "rank", label: tt("thRank"), num: false }]
        .concat(dims.map(d => ({ key: d, label: DIMENSIONS[d].label, num: false })))
        .concat([
          { key: "kg", label: tt("thQty"), num: true },
          { key: "usd", label: tt("thValue"), num: true },
          { key: "unitPrice", label: tt("thUnitPrice"), num: true },
          { key: "share", label: tt("thShare"), num: true },
        ]);
      cols.forEach(c => {
        const th = document.createElement("th");
        if (c.num) th.classList.add("num-col");
        th.textContent = c.label;
        if (c.key !== "rank" && c.key !== "share") {
          if (state.tableSort.key === c.key) {
            const arrow = document.createElement("span");
            arrow.className = "arrow"; arrow.textContent = state.tableSort.dir === "asc" ? "↑" : "↓";
            th.appendChild(arrow);
          }
          th.addEventListener("click", () => {
            if (state.tableSort.key === c.key) state.tableSort.dir = state.tableSort.dir === "asc" ? "desc" : "asc";
            else state.tableSort = { key: c.key, dir: "desc" };
            renderTable();
          });
        }
        thead.appendChild(th);
      });

      const tbody = document.getElementById("pivot-tbody");
      tbody.textContent = "";
      groups.slice(0, 300).forEach((g, i) => {
        const tr = document.createElement("tr");
        const rankTd = document.createElement("td"); rankTd.className = "rank num"; rankTd.textContent = String(i + 1);
        tr.appendChild(rankTd);
        dims.forEach((d, di) => {
          const td = document.createElement("td");
          if (d === "flow") {
            const tag = document.createElement("span"); tag.className = "flow-tag";
            const dot = document.createElement("span"); dot.className = "dot"; dot.style.background = FLOW_COLOR[g.parts[di]];
            tag.appendChild(dot); tag.appendChild(document.createTextNode(FLOW_LABEL_I18N[lang][g.parts[di]]));
            td.appendChild(tag);
          } else {
            td.textContent = DIMENSIONS[d].display(g.parts[di]);
          }
          tr.appendChild(td);
        });
        const kgTd = document.createElement("td"); kgTd.className = "num-col num"; kgTd.textContent = fmtKg(g.kg);
        tr.appendChild(kgTd);
        const usdTd = document.createElement("td"); usdTd.className = "num-col num"; usdTd.textContent = fmtUsdFull(g.usd);
        tr.appendChild(usdTd);
        const priceTd = document.createElement("td"); priceTd.className = "num-col num"; priceTd.textContent = fmtUnitPrice(g.unitPrice);
        tr.appendChild(priceTd);
        const shareTd = document.createElement("td"); shareTd.className = "num-col";
        const shareWrap = document.createElement("div"); shareWrap.className = "share-bar-wrap";
        const pct = Math.max(0, Math.min(100, (g.usd / total) * 100));
        const bar = document.createElement("div"); bar.className = "share-bar";
        const fill = document.createElement("span"); fill.style.width = pct + "%"; bar.appendChild(fill);
        const pctText = document.createElement("span"); pctText.className = "num"; pctText.style.fontSize = "12px";
        pctText.textContent = pct.toFixed(1) + "%";
        shareWrap.appendChild(bar); shareWrap.appendChild(pctText);
        shareTd.appendChild(shareWrap);
        tr.appendChild(shareTd);
        tbody.appendChild(tr);
      });

      document.getElementById("table-count").textContent =
        groups.length > 300 ? tt("tableCountLimited")(300, groups.length) : tt("tableCountAll")(groups.length);
      document.getElementById("table-total").textContent = tt("tableTotal")(fmtUsdFull(total));
    }

    document.getElementById("table-search").addEventListener("input", (e) => {
      state.tableSearch = e.target.value.trim();
      renderTable();
    });

    function setBadgeText(id, prefixKey, value) {
      const el = document.getElementById(id);
      el.textContent = "";
      const prefix = document.createElement("span");
      prefix.className = "badge-prefix";
      prefix.textContent = tt(prefixKey);
      el.appendChild(prefix);
      el.appendChild(document.createTextNode(value));
    }

    function renderUnitPriceBadge() {
      const rows = filteredRows();
      const usd = rows.reduce((s, r) => s + (r[5] || 0), 0);
      const kg = rows.reduce((s, r) => s + (r[6] || 0), 0);
      setBadgeText("unit-price-badge", "unitPriceBadgePrefix", fmtUnitPrice(kg ? (usd / kg) * 1000 : null));
      setBadgeText("tonnage-badge", "tonnageBadgePrefix", fmtKg(kg));
    }

    function renderAll() {
      renderCountrySelected();
      renderKpis();
      renderUnitPriceBadge();
      renderTopChart();
      renderTrendChart();
      renderTable();
    }

    // Dil değişince sabit arayüz metinleri (etiketler, başlıklar, tooltip
    // title'ları, placeholder'lar) yeniden yazılır + ürün çipleri/kırılım
    // butonları (çevrilen etiketler) yeniden kurulur + tüm kartlar yeniden
    // render edilir. state/filtreler ham (Türkçe/koda bağlı) değerde kalır,
    // sadece GÖRÜNÜM çevriliyor.
    function applyLanguage(newLang) {
      lang = newLang;
      document.getElementById("tuik-label-flow").textContent = tt("filterFlowLabel");
      document.getElementById("tuik-label-period").textContent = tt("filterPeriodLabel");
      document.getElementById("tuik-label-quickselect").textContent = tt("filterQuickSelectLabel");
      const groupLabel = document.getElementById("tuik-label-product-group");
      if (groupLabel) groupLabel.textContent = tt("filterProductGroupLabel");
      document.getElementById("tuik-label-product").textContent = tt("filterProductLabel");
      document.getElementById("tuik-label-country").textContent = tt("filterCountryLabel");
      document.querySelector('#flow-filter .seg[data-value="all"]').textContent = tt("flowAll");
      document.querySelector('#flow-filter .seg[data-value="0"]').textContent = FLOW_LABEL_I18N[lang][0];
      document.querySelector('#flow-filter .seg[data-value="1"]').textContent = FLOW_LABEL_I18N[lang][1];
      document.querySelector('#period-presets .seg[data-preset="ytd"]').textContent = tt("presetYtd");
      document.querySelector('#period-presets .seg[data-preset="12m"]').textContent = tt("preset12m");
      document.querySelector('#period-presets .seg[data-preset="all"]').textContent = tt("presetAll");
      document.getElementById("country-search").placeholder = tt("countrySearchPlaceholder");
      document.getElementById("reset-filters").textContent = tt("resetFiltersBtn");
      document.getElementById("tuik-breakdown-title").textContent = tt("breakdownTitle");
      document.getElementById("unit-price-badge").title = tt("unitPriceBadgeTitle");
      document.getElementById("tonnage-badge").title = tt("tonnageBadgeTitle");
      document.getElementById("tuik-trend-title").textContent = tt("trendTitle");
      document.getElementById("trend-prev").title = tt("prevPeriodTitle");
      document.getElementById("trend-next").title = tt("nextPeriodTitle");
      document.getElementById("tuik-price-chart-title").textContent = tt("priceChartTitle");
      document.getElementById("tuik-detail-table-title").textContent = tt("detailTableTitle");
      document.getElementById("table-search").placeholder = tt("tableSearchPlaceholder");
      buildProductChips();
      buildGroupControls();
      renderAll();
    }
    window.__registerI18nPanel(applyLanguage);

    buildPeriodControls();
    buildFlowFilter();
    buildCountrySearch();
    setupTrendNav();
    setupTrendHighlight();
    applyLanguage(lang); // sabit metinleri doğru dilde yazar + çipleri/kırılımı kurar + ilk render'ı yapar
  }

  // Yükleme başarısız olursa TÜİK sekmesine tekrar tıklamak yeniden dener
  // (önce hata kalıcıydı; sayfa yenilenene kadar sekme boş kalıyordu).
  let tuikLoading = false, tuikLoaded = false;
  function loadTuik() {
    if (tuikLoading || tuikLoaded) return;
    tuikLoading = true;
    window.__setStatus(tt("loading"), true);
    fetchAllRows()
      .then(({ rows }) => {
        tuikLoaded = true;
        window.__updateStatusFromCache("trade");
        init(rows);
      })
      .catch(err => {
        console.error(err);
        window.__setStatus(tt("dataError"), false);
      })
      .finally(() => { tuikLoading = false; });
  }
  window.__tuikRetry = loadTuik;
  loadTuik();
})();

// ---------------------------------------------------------------------------
// Sekme yöneticisi — TÜİK / WASDE / Ticaret Borsası arasında geçişi tek yerden
// yönetir. Her sekme kendi IIFE'sinde register() ile kaydolur; sekmeye ilk
// tıklandığında onActivate çağrılır (lazy-fetch için kullanılıyor).
window.__tabManager = (function () {
  const tabs = [];
  function show(activeTabId) {
    tabs.forEach(t => {
      const isActive = t.tabId === activeTabId;
      document.getElementById(t.tabId).classList.toggle("active", isActive);
      document.getElementById(t.tabId).setAttribute("aria-selected", isActive ? "true" : "false");
      document.getElementById(t.panelId).hidden = !isActive;
      if (isActive && t.onActivate) t.onActivate();
    });
  }
  function register(tabId, panelId, onActivate) {
    tabs.push({ tabId, panelId, onActivate });
    document.getElementById(tabId).addEventListener("click", () => show(tabId));
  }
  register("tab-tuik", "tuik-panel", () => { window.__updateStatusFromCache("trade"); if (window.__tuikRetry) window.__tuikRetry(); });
  return { register };
})();

// ---------------------------------------------------------------------------
// WASDE (USDA) sekmesi — TÜİK'ten tamamen ayrı bir kaynak/veri modeli olduğu
// için kasıtlı olarak ayrı bir IIFE: kendi state'i, kendi fetch'i, kendi
// render'ı. Yalnızca sekmeye ilk tıklandığında veri çekilir (gereksiz istek
// yok), TÜİK panelindeki state'e hiç dokunmaz.
(function () {
  "use strict";

  const cfg = window.TUIK_DASHBOARD_CONFIG;

  // ---------- i18n (TR/EN/RU) — site geneli window.__registerI18nPanel'e
  // kayıtlı. Commodity/region adları ve tablo satır başlıkları (measure) +
  // birimler (unit) sabit/kapalı kümeler (USDA'nın kendi kodları) olduğu
  // için kod bazlı çeviri sözlükleriyle çevriliyor; DB'nin kendi Türkçe
  // metni (measure_label_tr/unit_label_tr) sadece TR'de ve sözlükte
  // karşılığı olmayan (yeni/beklenmeyen) kodlarda yedek olarak kullanılıyor.
  let lang = "tr";
  const COMMODITY_LABELS = {
    tr: { corn: "Mısır", soybeans: "Soya Fasulyesi", soybean_meal: "Soya Küspesi", soybean_oil: "Soya Yağı" },
    en: { corn: "Corn", soybeans: "Soybeans", soybean_meal: "Soybean Meal", soybean_oil: "Soybean Oil" },
    ru: { corn: "Кукуруза", soybeans: "Соевые бобы", soybean_meal: "Соевый шрот", soybean_oil: "Соевое масло" },
  };
  const REGION_LABELS = {
    tr: { world: "Dünya", world_less_china: "Dünya (Çin Hariç)", united_states: "ABD", total_foreign: "ABD Dışı Toplam", china: "Çin" },
    en: { world: "World", world_less_china: "World (Excl. China)", united_states: "United States", total_foreign: "Total Foreign", china: "China" },
    ru: { world: "Мир", world_less_china: "Мир (без Китая)", united_states: "США", total_foreign: "Всего за рубежом", china: "Китай" },
  };
  const SCOPE_LABELS = {
    tr: { us: "ABD", world: "Dünya" },
    en: { us: "US", world: "World" },
    ru: { us: "США", world: "Мир" },
  };
  const MEASURE_LABELS = {
    tr: {
      area_harvested: "Hasat Edilen Alan", area_planted: "Ekilen Alan", avg_price: "Ortalama Fiyat",
      beginning_stocks: "Devreden Stok (Dönem Başı)", biofuel: "Biyoyakıt Kullanımı",
      crush: "Kırma (İşleme) Kullanımı (Yurtiçi)", crushings: "Kırma (İşleme) Miktarı",
      domestic_disappearance: "Yurtiçi Tüketim", domestic_total: "Toplam Yurtiçi Kullanım",
      ending_stocks: "Dönem Sonu Stok (Devreden Stok)", ethanol_byproducts: "Etanol ve Yan Ürün Kullanımı",
      exports: "İhracat", feed: "Yem Kullanımı (Yurtiçi)", feed_and_residual: "Yem ve Diğer Kullanım",
      food_feed_other_industrial: "Gıda, Yem ve Diğer Sanayi Kullanımı", food_seed_industrial: "Gıda, Tohumluk ve Sanayi Kullanımı",
      imports: "İthalat", production: "Üretim", residual: "Diğer/Artık Kullanım", seed: "Tohumluk Kullanımı",
      supply_total: "Toplam Arz", use_total: "Toplam Kullanım", yield_per_acre: "Dekar (Acre) Verimi",
    },
    en: {
      area_harvested: "Area Harvested", area_planted: "Area Planted", avg_price: "Average Price",
      beginning_stocks: "Beginning Stocks", biofuel: "Biofuel Use",
      crush: "Crush (Domestic) Use", crushings: "Crushings",
      domestic_disappearance: "Domestic Disappearance", domestic_total: "Total Domestic Use",
      ending_stocks: "Ending Stocks", ethanol_byproducts: "Ethanol & By-product Use",
      exports: "Exports", feed: "Feed (Domestic) Use", feed_and_residual: "Feed and Residual",
      food_feed_other_industrial: "Food, Feed & Other Industrial Use", food_seed_industrial: "Food, Seed & Industrial Use",
      imports: "Imports", production: "Production", residual: "Residual Use", seed: "Seed Use",
      supply_total: "Total Supply", use_total: "Total Use", yield_per_acre: "Yield per Acre",
    },
    ru: {
      area_harvested: "Убранная площадь", area_planted: "Посевная площадь", avg_price: "Средняя цена",
      beginning_stocks: "Начальные запасы", biofuel: "Использование на биотопливо",
      crush: "Переработка (внутр.)", crushings: "Объём переработки",
      domestic_disappearance: "Внутреннее потребление", domestic_total: "Общее внутр. потребление",
      ending_stocks: "Конечные запасы", ethanol_byproducts: "Этанол и побочные продукты",
      exports: "Экспорт", feed: "Использование на корм (внутр.)", feed_and_residual: "Корм и прочее",
      food_feed_other_industrial: "Продовольствие, корм и промышленность", food_seed_industrial: "Продовольствие, семена и пром.",
      imports: "Импорт", production: "Производство", residual: "Прочее использование", seed: "Использование на семена",
      supply_total: "Общее предложение", use_total: "Общее использование", yield_per_acre: "Урожайность с акра",
    },
  };
  const UNIT_LABELS = {
    tr: { dollars_per_ton: "$ / Ton", metric_tons_per_hectare: "Ton / Hektar", million_acres: "Milyon Acre", million_metric_tons: "Milyon Metrik Ton", percent: "%" },
    en: { dollars_per_ton: "$/ton", metric_tons_per_hectare: "ton/hectare", million_acres: "million acres", million_metric_tons: "million metric tons", percent: "%" },
    ru: { dollars_per_ton: "$/т", metric_tons_per_hectare: "т/га", million_acres: "млн акров", million_metric_tons: "млн метр. тонн", percent: "%" },
  };
  const WASDE_STRINGS = {
    tr: {
      bannerStrong: "WASDE, TÜİK'ten tamamen ayrı bir sistem.",
      bannerBody: "TÜİK Türkiye'nin gerçek gümrük ihracat/ithalat rakamlarını verir; WASDE ise ABD Tarım Bakanlığı'nın her ay yayınladığı, Türkiye'ye özgü olmayan küresel üretim/arz/talep/stok <em>tahminidir</em>. İkisi aynı birimde veya aynı kapsamda değildir, doğrudan toplanıp çıkarılamaz.",
      labelProduct: "Ürün", labelScope: "Kapsam", labelRegion: "Bölge",
      tableTitle: "Bilanço tablosu",
      noDataYet: "Henüz veri yok", tableNoDataYet: "Bilanço tablosu — henüz veri yüklenmedi",
      fetchError: "Veri çekilemedi", tableFetchError: "Bilanço tablosu yüklenemedi — Supabase bağlantısını kontrol edin",
      worldUnavailableTitle: "WASDE bu ürün için Dünya tablosu yayınlamıyor (sadece ABD)",
      momLabel: "Önceki rapora göre", yoyLabel: "Önceki yıla göre",
      tableTitlePattern: (commodity, scope) => `${commodity} — ${scope} Arz-Talep Bilançosu`,
      thItem: "Kalem", thMom: "Bir Önceki Rapora Göre", thYoy: "Bir Önceki Yıla Göre",
      noDataCombo: "Bu kombinasyon için veri yok.",
    },
    en: {
      bannerStrong: "WASDE is a completely separate system from TurkStat.",
      bannerBody: "TurkStat gives Turkey's actual customs export/import figures; WASDE is the US Department of Agriculture's monthly <em>estimate</em> of global production/supply/demand/stocks, not specific to Turkey. The two are not in the same unit or scope and cannot be directly added or subtracted.",
      labelProduct: "Product", labelScope: "Scope", labelRegion: "Region",
      tableTitle: "Balance sheet",
      noDataYet: "No data yet", tableNoDataYet: "Balance sheet — no data loaded yet",
      fetchError: "Failed to fetch data", tableFetchError: "Failed to load balance sheet — check the Supabase connection",
      worldUnavailableTitle: "WASDE does not publish a World table for this commodity (US only)",
      momLabel: "vs. previous report", yoyLabel: "vs. previous year",
      tableTitlePattern: (commodity, scope) => `${commodity} — ${scope} Supply & Demand Balance`,
      thItem: "Item", thMom: "vs. Previous Report", thYoy: "vs. Previous Year",
      noDataCombo: "No data for this combination.",
    },
    ru: {
      bannerStrong: "WASDE — система, полностью отдельная от TurkStat.",
      bannerBody: "TurkStat даёт реальные таможенные данные Турции по экспорту/импорту; WASDE — это ежемесячная <em>оценка</em> Минсельхоза США мирового производства/предложения/спроса/запасов, не специфичная для Турции. Они не в одной единице измерения и не в одном охвате, их нельзя напрямую складывать или вычитать.",
      labelProduct: "Продукт", labelScope: "Охват", labelRegion: "Регион",
      tableTitle: "Балансовая таблица",
      noDataYet: "Пока нет данных", tableNoDataYet: "Балансовая таблица — данные ещё не загружены",
      fetchError: "Не удалось загрузить данные", tableFetchError: "Не удалось загрузить балансовую таблицу — проверьте подключение к Supabase",
      worldUnavailableTitle: "WASDE не публикует мировую таблицу для этого продукта (только США)",
      momLabel: "к пред. отчёту", yoyLabel: "к пред. году",
      tableTitlePattern: (commodity, scope) => `${commodity} — Баланс спроса и предложения (${scope})`,
      thItem: "Показатель", thMom: "К пред. отчёту", thYoy: "К пред. году",
      noDataCombo: "Нет данных для этой комбинации.",
    },
  };
  function tt(key) { return WASDE_STRINGS[lang][key]; }
  function translateMeasure(code, fallbackTr) {
    if (lang === "tr") return fallbackTr;
    return (MEASURE_LABELS[lang] && MEASURE_LABELS[lang][code]) || fallbackTr;
  }
  function translateUnit(code, fallbackTr) {
    if (lang === "tr") return fallbackTr;
    return (UNIT_LABELS[lang] && UNIT_LABELS[lang][code]) || fallbackTr;
  }

  const COMMODITIES = ["corn", "soybeans", "soybean_meal", "soybean_oil"];
  // Dördü de hem ABD hem Dünya kapsamında yayınlanıyor — eskiden Soya
  // Yağı'nda Dünya tablosu olmadığı varsayılıp hiç çekilmiyordu, bu yanlıştı
  // (kaynakta "World Soybean Oil Supply and Use" tablosu var, bkz. wasde/parser.py).
  const WORLD_AVAILABLE = { corn: true, soybeans: true, soybean_meal: true, soybean_oil: true };
  const REGIONS = ["world", "world_less_china", "united_states", "total_foreign", "china"];
  const MEASURE_ORDER = [
    "area_planted", "area_harvested", "yield_per_acre",
    "beginning_stocks", "production", "imports", "supply_total",
    "feed", "crush", "feed_and_residual", "food_seed_industrial", "ethanol_byproducts",
    "domestic_disappearance", "biofuel", "food_feed_other_industrial", "domestic_total",
    "seed", "residual", "exports", "use_total", "ending_stocks",
    "avg_price",
  ];
  const MONTH_ORDER = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
  const FEATURED_ORDER = ["ending_stocks", "production", "exports", "avg_price", "domestic_total"];

  function periodSortKey(label) {
    const my = label.slice(0, 7); // "2026/27"
    const m = /([A-Z][a-z]{2})\s*$/.exec(label);
    const monthIdx = m && MONTH_ORDER[m[1]] != null ? MONTH_ORDER[m[1]] : -1;
    return my + "_" + String(monthIdx + 1).padStart(2, "0");
  }

  function fmtWasdeValue(value, unitLabel) {
    if (value == null || isNaN(value)) return "—";
    const num = Math.abs(value) >= 100
      ? value.toLocaleString("tr-TR", { maximumFractionDigits: 0 })
      : value.toLocaleString("tr-TR", { maximumFractionDigits: 2 });
    return num + " " + unitLabel;
  }

  function fmtPct(value) {
    if (value == null || isNaN(value)) return null;
    return (value >= 0 ? "+" : "") + value.toFixed(1) + "%";
  }

  const CACHE_TTL_MS = 30 * 60 * 1000; // 30 dk — WASDE ayda bir güncelleniyor

  async function fetchWasdeRows() {
    const cached = window.__supaCache.get("wasde", CACHE_TTL_MS);
    if (cached) return cached;

    const headers = { apikey: cfg.SUPABASE_ANON_KEY, Authorization: `Bearer ${cfg.SUPABASE_ANON_KEY}` };
    // Sayfalar PARALEL çekiliyor (fetchAllPagesParallel) — önceden 1000'erlik
    // sayfalar art arda bekleniyordu; TÜİK'in ~35 bin satırı bu yüzden
    // 10-25 sn sürüyordu (canlıda ölçüldü).
    const rows = await fetchAllPagesParallel(
      `${cfg.SUPABASE_URL}/rest/v1/wasde_stats?select=report_date,release_number,commodity,scope,region,period_label,marketing_year,measure,measure_label_tr,value,unit,unit_label_tr&order=id.asc`,
      headers
    );
    window.__supaCache.set("wasde", rows);
    return rows;
  }

  function init(allRows) {
    if (!allRows.length) {
      document.getElementById("wasde-release-badge").textContent = tt("noDataYet");
      document.getElementById("wasde-table-title").textContent = tt("tableNoDataYet");
      return;
    }

    const latestReportDate = allRows.reduce((max, r) => (r.report_date > max ? r.report_date : max), allRows[0].report_date);
    const rows = allRows.filter(r => r.report_date === latestReportDate);
    const latestRelease = rows[0].release_number;

    function updateBadge() {
      const d = new Date(latestReportDate + "T00:00:00");
      const dateLocale = lang === "tr" ? "tr-TR" : lang === "ru" ? "ru-RU" : "en-US";
      document.getElementById("wasde-release-badge").textContent = `WASDE-${latestRelease} · ${d.toLocaleDateString(dateLocale, { day: "numeric", month: "long", year: "numeric" })}`;
    }
    updateBadge();

    const state = { commodity: "corn", scope: "us", region: "world" };

    function currentRows() {
      return rows.filter(r => {
        if (r.commodity !== state.commodity) return false;
        if (r.scope !== state.scope) return false;
        if (state.scope === "world" && r.region !== state.region) return false;
        return true;
      });
    }

    function periodsFor(rs) {
      const set = new Set(rs.map(r => r.period_label));
      return [...set].sort((a, b) => periodSortKey(a).localeCompare(periodSortKey(b)));
    }

    function buildCommodityControls() {
      const wrap = document.getElementById("wasde-commodity");
      wrap.textContent = "";
      COMMODITIES.forEach(key => {
        const btn = document.createElement("button");
        btn.className = "seg" + (state.commodity === key ? " active" : "");
        btn.type = "button";
        btn.textContent = COMMODITY_LABELS[lang][key];
        btn.addEventListener("click", () => {
          state.commodity = key;
          if (state.scope === "world" && !WORLD_AVAILABLE[key]) {
            state.scope = "us";
            document.querySelectorAll("#wasde-scope .seg").forEach(b => b.classList.toggle("active", b.dataset.value === "us"));
          }
          wrap.querySelectorAll(".seg").forEach(b => b.classList.toggle("active", b === btn));
          renderAll();
        });
        wrap.appendChild(btn);
      });
    }

    function buildScopeControls() {
      const wrap = document.getElementById("wasde-scope");
      wrap.querySelectorAll(".seg").forEach(btn => {
        btn.addEventListener("click", () => {
          if (btn.dataset.value === "world" && !WORLD_AVAILABLE[state.commodity]) return;
          state.scope = btn.dataset.value;
          wrap.querySelectorAll(".seg").forEach(b => b.classList.toggle("active", b === btn));
          renderAll();
        });
      });
    }

    function buildRegionControls() {
      const wrap = document.getElementById("wasde-region");
      wrap.textContent = "";
      REGIONS.forEach(key => {
        const btn = document.createElement("button");
        btn.className = "seg" + (state.region === key ? " active" : "");
        btn.type = "button";
        btn.textContent = REGION_LABELS[lang][key];
        btn.addEventListener("click", () => {
          state.region = key;
          wrap.querySelectorAll(".seg").forEach(b => b.classList.toggle("active", b === btn));
          renderAll();
        });
        wrap.appendChild(btn);
      });
    }

    function renderRegionVisibility() {
      document.getElementById("wasde-region-group").style.display = state.scope === "world" ? "" : "none";
      const worldBtn = document.querySelector('#wasde-scope .seg[data-value="world"]');
      worldBtn.disabled = !WORLD_AVAILABLE[state.commodity];
      worldBtn.title = WORLD_AVAILABLE[state.commodity] ? "" : tt("worldUnavailableTitle");
    }

    function renderKpis() {
      const rs = currentRows();
      const periods = periodsFor(rs);
      const latestPeriod = periods[periods.length - 1];
      const byMeasure = {};
      rs.forEach(r => { (byMeasure[r.measure] = byMeasure[r.measure] || {})[r.period_label] = r; });

      const featured = FEATURED_ORDER.filter(m => byMeasure[m] && byMeasure[m][latestPeriod]).slice(0, 4);

      const container = document.getElementById("wasde-kpi-row");
      container.textContent = "";
      featured.forEach(measure => {
        const cell = byMeasure[measure][latestPeriod];
        const tile = document.createElement("div");
        tile.className = "stat-tile";
        const label = document.createElement("div");
        label.className = "label"; label.textContent = translateMeasure(measure, cell.measure_label_tr) + " (" + latestPeriod + ")";
        const value = document.createElement("div");
        value.className = "value num"; value.textContent = fmtWasdeValue(cell.value, translateUnit(cell.unit, cell.unit_label_tr));
        tile.appendChild(label); tile.appendChild(value);

        // Önceden sadece "ending_stocks" için mom/yoy delta gösteriliyordu
        // ("üretim neden % değişim vermiyor" diye sorulunca genelleştirildi)
        // — artık KPI kutusuna çıkan HER ölçü (production dahil) için çalışır.
        const momKey = measure + "_mom_change_pct", yoyKey = measure + "_yoy_change_pct";
        const mom = byMeasure[momKey] && byMeasure[momKey][latestPeriod];
        const yoy = byMeasure[yoyKey] && byMeasure[yoyKey][latestPeriod];
        [[tt("momLabel"), mom], [tt("yoyLabel"), yoy]].forEach(([suffix, r]) => {
          if (!r) return;
          const d2 = document.createElement("div");
          const dir = r.value > 0.05 ? "up" : r.value < -0.05 ? "down" : "flat";
          d2.className = "delta " + dir;
          d2.textContent = (r.value >= 0 ? "▲ " : "▼ ") + Math.abs(r.value).toFixed(1) + "% " + suffix;
          tile.appendChild(d2);
        });
        container.appendChild(tile);
      });
    }

    function renderTable() {
      const rs = currentRows();
      const periods = periodsFor(rs);
      const byMeasure = new Map();
      rs.forEach(r => {
        if (r.measure.endsWith("_change_pct")) return;
        if (!byMeasure.has(r.measure)) byMeasure.set(r.measure, { label: translateMeasure(r.measure, r.measure_label_tr), unit: translateUnit(r.unit, r.unit_label_tr), byPeriod: {} });
        byMeasure.get(r.measure).byPeriod[r.period_label] = r.value;
      });
      // Önceden sadece ending_stocks için mom/yoy vardı — artık her ölçünün
      // kendi "<measure>_mom_change_pct" / "<measure>_yoy_change_pct"
      // serisi olabiliyor (bkz. wasde/records.py compute_change_trends).
      const trendByMeasure = new Map();
      rs.forEach(r => {
        const momSuffix = "_mom_change_pct", yoySuffix = "_yoy_change_pct";
        if (r.measure.endsWith(momSuffix)) {
          const base = r.measure.slice(0, -momSuffix.length);
          if (!trendByMeasure.has(base)) trendByMeasure.set(base, { mom: {}, yoy: {} });
          trendByMeasure.get(base).mom[r.period_label] = r.value;
        } else if (r.measure.endsWith(yoySuffix)) {
          const base = r.measure.slice(0, -yoySuffix.length);
          if (!trendByMeasure.has(base)) trendByMeasure.set(base, { mom: {}, yoy: {} });
          trendByMeasure.get(base).yoy[r.period_label] = r.value;
        }
      });

      const measures = [...byMeasure.keys()].sort((a, b) => {
        const ia = MEASURE_ORDER.indexOf(a), ib = MEASURE_ORDER.indexOf(b);
        return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
      });

      const commodityLabel = COMMODITY_LABELS[lang][state.commodity];
      const scopeLabel = state.scope === "us" ? SCOPE_LABELS[lang].us : REGION_LABELS[lang][state.region];
      document.getElementById("wasde-table-title").textContent = tt("tableTitlePattern")(commodityLabel, scopeLabel);

      const thead = document.getElementById("wasde-thead");
      thead.textContent = "";
      const headCols = [tt("thItem")].concat(periods).concat([tt("thMom"), tt("thYoy")]);
      headCols.forEach(label => {
        const th = document.createElement("th");
        th.textContent = label;
        if (label !== tt("thItem")) th.classList.add("num-col");
        thead.appendChild(th);
      });

      const tbody = document.getElementById("wasde-tbody");
      tbody.textContent = "";
      if (!measures.length) {
        const tr = document.createElement("tr");
        const td = document.createElement("td");
        td.textContent = tt("noDataCombo");
        td.colSpan = headCols.length;
        tr.appendChild(td);
        tbody.appendChild(tr);
        return;
      }

      measures.forEach(measure => {
        const m = byMeasure.get(measure);
        const tr = document.createElement("tr");
        const labelTd = document.createElement("td");
        labelTd.textContent = m.label;
        tr.appendChild(labelTd);
        periods.forEach(p => {
          const td = document.createElement("td");
          td.className = "num-col num";
          td.textContent = m.byPeriod[p] != null ? fmtWasdeValue(m.byPeriod[p], m.unit) : "—";
          tr.appendChild(td);
        });
        const trend = trendByMeasure.get(measure);
        [trend && trend.mom, trend && trend.yoy].forEach(bucket => {
          const td = document.createElement("td");
          td.className = "num-col";
          const v = bucket && bucket[periods[periods.length - 1]];
          if (v != null) {
            const pill = document.createElement("span");
            pill.className = "trend-pill " + (v > 0.05 ? "up" : v < -0.05 ? "down" : "flat");
            pill.textContent = fmtPct(v);
            td.appendChild(pill);
          } else {
            td.textContent = "—";
          }
          tr.appendChild(td);
        });
        tbody.appendChild(tr);
      });
    }

    function renderAll() {
      renderRegionVisibility();
      renderKpis();
      renderTable();
    }

    function applyLanguage(newLang) {
      lang = newLang;
      document.getElementById("wasde-banner-strong").textContent = tt("bannerStrong");
      document.getElementById("wasde-banner-body").innerHTML = tt("bannerBody");
      document.getElementById("wasde-label-product").textContent = tt("labelProduct");
      document.getElementById("wasde-label-scope").textContent = tt("labelScope");
      document.getElementById("wasde-label-region").textContent = tt("labelRegion");
      document.querySelector('#wasde-scope .seg[data-value="us"]').textContent = SCOPE_LABELS[lang].us;
      document.querySelector('#wasde-scope .seg[data-value="world"]').textContent = SCOPE_LABELS[lang].world;
      updateBadge();
      buildCommodityControls();
      buildRegionControls();
      renderAll();
    }
    window.__registerI18nPanel(applyLanguage);

    buildScopeControls();
    applyLanguage(lang);
  }

  let loaded = false;
  window.__tabManager.register("tab-wasde", "wasde-panel", () => {
    window.__updateStatusFromCache("wasde");
    if (loaded) return;
    loaded = true;
    fetchWasdeRows()
      .then(rows => { window.__updateStatusFromCache("wasde"); lang = window.__appLang || "tr"; init(rows); })
      .catch(err => {
        console.error(err);
        loaded = false; // sekmeye tekrar gelinince yeniden denensin
        document.getElementById("wasde-release-badge").textContent = tt("fetchError");
        document.getElementById("wasde-table-title").textContent = tt("tableFetchError");
      });
  });
})();

// ---------------------------------------------------------------------------
// Ticaret Borsası "Özet" alt sekmesi — TÜRİB (Mısır 1.Sınıf) ve KTB (Mısır)
// ağırlıklı ortalama fiyatlarını TCMB günlük USD/TRY kuruyla birlikte tek
// grafik + tabloda gösterir. Sadece ağırlıklı ortalama — min/max limit yok
// (UZTB'de Mısır işlem görmüyor, sadece Ayçiçek var, bu yüzden dahil değil).
(function () {
  "use strict";

  const cfg = window.TUIK_DASHBOARD_CONFIG;
  const TURIB_COLOR = "var(--series-export)";
  const KTB_COLOR = "var(--series-import)";
  const GTB_COLOR = "var(--cat-3)";
  const ETB_COLOR = "var(--cat-6)";
  const CHART_W = 960, CHART_H = 260, PADL = 70, PADR = 20, PADT = 16, PADB = 28;

  // ---------- i18n (TR/EN/RU) — site geneli window.__registerI18nPanel'e
  // kayıtlı. Bu panelin bütün metinleri sabit/kompoze (TÜRİB/KTB/TCMB/
  // USD/TRY kısaltmaları hariç — bunlar kurum/kod kısaltması, çevrilmiyor),
  // bu yüzden her dil için hazır tam cümleler tutuluyor.
  const SUMMARY_LOCALES = { tr: "tr-TR", en: "en-US", ru: "ru-RU" };
  const SUMMARY_STRINGS = {
    tr: {
      bannerStrong: "Mısır fiyat özeti",
      bannerBody: " — TÜRİB (Mısır 1.Sınıf), KTB (Mısır), GTB (Mısır) ve ETB (Mısır) ortalama fiyatları, TCMB günlük USD/TRY kuruyla birlikte. Sadece ortalama gösterilir, alt/üst limit yok.",
      chartTitle: "Mısır fiyat eğilimi", tableTitle: "Günlük veriler",
      labelDateRange: "Tarih Aralığı", labelQuickSelect: "Hızlı seçim",
      preset30: "Son 30 Gün", preset90: "Son 90 Gün", presetAll: "Tüm Zamanlar",
      legendTurib: "TÜRİB Mısır (1.Sınıf)", legendKtb: "KTB Mısır", legendGtb: "GTB Mısır", legendEtb: "ETB Mısır",
      kpiTurib: "TÜRİB Mısır (son)", kpiKtb: "KTB Mısır (son)", kpiGtb: "GTB Mısır (son)", kpiEtb: "ETB Mısır (son)", kpiUsd: "USD/TRY (TCMB, son)",
      thDate: "Tarih", thUsd: "USD/TRY (TCMB)", thTuribTl: "TÜRİB Mısır (TL/ton)", thTuribUsd: "TÜRİB Mısır (USD/ton)", thKtbTl: "KTB Mısır (TL/ton)", thKtbUsd: "KTB Mısır (USD/ton)", thGtbTl: "GTB Mısır (TL/ton)", thEtbTl: "ETB Mısır (TL/ton)", thGtbUsd: "GTB Mısır (USD/ton)", thEtbUsd: "ETB Mısır (USD/ton)",
      exportBtn: "Excel'e aktar (CSV)", prevPageTitle: "Önceki sayfa", nextPageTitle: "Sonraki sayfa",
      noDataChart: "Henüz veri yok.", noDataRangeUsd: "Bu aralıkta USD kuru eşleşen veri yok.", noDataRange: "Bu aralıkta veri yok.",
      tooltipTurib: "TÜRİB Mısır", tooltipKtb: "KTB Mısır", tooltipGtb: "GTB Mısır", tooltipEtb: "ETB Mısır", tooltipUsd: "USD/TRY",
      asofPrefix: "Son veri: ", asofNoData: "Veri yok", asofError: "Veri çekilemedi", asofLoading: "Yükleniyor…",
      priceSuffix: " TL/ton",
      selectedDayLabel: "Seçili Gün", selectedDayPrefix: "Seçili gün: ", backToToday: "✕",
      commodityLabel: "Ürün", commodityMisir: "Mısır", commodityAycicek: "Ayçiçek",
    },
    en: {
      bannerStrong: "Corn price summary",
      bannerBody: " — TÜRİB (Corn Class 1), KTB (Corn), GTB (Corn) and ETB (Corn) average prices, together with TCMB's daily USD/TRY rate. Only the average is shown, no low/high range.",
      chartTitle: "Corn price trend", tableTitle: "Daily data",
      labelDateRange: "Date Range", labelQuickSelect: "Quick select",
      preset30: "Last 30 Days", preset90: "Last 90 Days", presetAll: "All Time",
      legendTurib: "TÜRİB Corn (Class 1)", legendKtb: "KTB Corn", legendGtb: "GTB Corn", legendEtb: "ETB Corn",
      kpiTurib: "TÜRİB Corn (latest)", kpiKtb: "KTB Corn (latest)", kpiGtb: "GTB Corn (latest)", kpiEtb: "ETB Corn (latest)", kpiUsd: "USD/TRY (TCMB, latest)",
      thDate: "Date", thUsd: "USD/TRY (TCMB)", thTuribTl: "TÜRİB Corn (TRY/ton)", thTuribUsd: "TÜRİB Corn (USD/ton)", thKtbTl: "KTB Corn (TRY/ton)", thKtbUsd: "KTB Corn (USD/ton)", thGtbTl: "GTB Corn (TRY/ton)", thEtbTl: "ETB Corn (TRY/ton)", thGtbUsd: "GTB Corn (USD/ton)", thEtbUsd: "ETB Corn (USD/ton)",
      exportBtn: "Export to Excel (CSV)", prevPageTitle: "Previous page", nextPageTitle: "Next page",
      noDataChart: "No data yet.", noDataRangeUsd: "No USD-matched data in this range.", noDataRange: "No data in this range.",
      tooltipTurib: "TÜRİB Corn", tooltipKtb: "KTB Corn", tooltipGtb: "GTB Corn", tooltipEtb: "ETB Corn", tooltipUsd: "USD/TRY",
      asofPrefix: "Latest data: ", asofNoData: "No data", asofError: "Failed to fetch data", asofLoading: "Loading…",
      priceSuffix: " TRY/ton",
      selectedDayLabel: "Selected Day", selectedDayPrefix: "Selected day: ", backToToday: "✕",
      commodityLabel: "Product", commodityMisir: "Corn", commodityAycicek: "Sunflower",
    },
    ru: {
      bannerStrong: "Сводка цен на кукурузу",
      bannerBody: " — средние цены TÜRİB (кукуруза, 1 класс), KTB (кукуруза), GTB (кукуруза) и ETB (кукуруза), вместе с дневным курсом USD/TRY ЦБ Турции (TCMB). Показана только средняя цена, без минимума/максимума.",
      chartTitle: "Динамика цены на кукурузу", tableTitle: "Суточные данные",
      labelDateRange: "Период", labelQuickSelect: "Быстрый выбор",
      preset30: "Последние 30 дней", preset90: "Последние 90 дней", presetAll: "Всё время",
      legendTurib: "TÜRİB Кукуруза (1 класс)", legendKtb: "KTB Кукуруза", legendGtb: "GTB Кукуруза", legendEtb: "ETB Кукуруза",
      kpiTurib: "TÜRİB Кукуруза (посл.)", kpiKtb: "KTB Кукуруза (посл.)", kpiGtb: "GTB Кукуруза (посл.)", kpiEtb: "ETB Кукуруза (посл.)", kpiUsd: "USD/TRY (TCMB, посл.)",
      thDate: "Дата", thUsd: "USD/TRY (TCMB)", thTuribTl: "TÜRİB Кукуруза (TRY/т)", thTuribUsd: "TÜRİB Кукуруза (USD/т)", thKtbTl: "KTB Кукуруза (TRY/т)", thKtbUsd: "KTB Кукуруза (USD/т)", thGtbTl: "GTB Кукуруза (TRY/т)", thEtbTl: "ETB Кукуруза (TRY/т)", thGtbUsd: "GTB Кукуруза (USD/т)", thEtbUsd: "ETB Кукуруза (USD/т)",
      exportBtn: "Экспорт в Excel (CSV)", prevPageTitle: "Предыдущая страница", nextPageTitle: "Следующая страница",
      noDataChart: "Пока нет данных.", noDataRangeUsd: "В этом диапазоне нет данных с курсом USD.", noDataRange: "Нет данных в этом диапазоне.",
      tooltipTurib: "TÜRİB Кукуруза", tooltipKtb: "KTB Кукуруза", tooltipGtb: "GTB Кукуруза", tooltipEtb: "ETB Кукуруза", tooltipUsd: "USD/TRY",
      asofPrefix: "Данные на: ", asofNoData: "Нет данных", asofError: "Не удалось загрузить данные", asofLoading: "Загрузка…",
      priceSuffix: " TRY/т",
      selectedDayLabel: "Выбранный день", selectedDayPrefix: "Выбранный день: ", backToToday: "✕",
      commodityLabel: "Продукт", commodityMisir: "Кукуруза", commodityAycicek: "Подсолнечник",
    },
  };
  let lang = "tr";
  function tt(key) { return SUMMARY_STRINGS[lang][key]; }

  function fmtPriceTon(v) {
    if (v == null || isNaN(v)) return "—";
    return v.toLocaleString(SUMMARY_LOCALES[lang], { minimumFractionDigits: 0, maximumFractionDigits: 0 }) + tt("priceSuffix");
  }
  function fmtUsdTon(v) {
    if (v == null || isNaN(v)) return "—";
    return "$" + v.toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 0 }) + "/ton";
  }
  function fmtUsdTry(v) {
    if (v == null || isNaN(v)) return "—";
    return v.toLocaleString(SUMMARY_LOCALES[lang], { minimumFractionDigits: 4, maximumFractionDigits: 4 });
  }
  function fmtDateShort(iso) {
    return new Date(iso + "T00:00:00").toLocaleDateString(SUMMARY_LOCALES[lang], { day: "2-digit", month: "short" });
  }
  function fmtDateFull(iso) {
    return new Date(iso + "T00:00:00").toLocaleDateString(SUMMARY_LOCALES[lang], { day: "numeric", month: "long", year: "numeric" });
  }

  const CACHE_TTL_MS = 3 * 60 * 60 * 1000; // 3 saat — kaynaklar günde bir güncelleniyor

  async function fetchPaginated(cacheKey, table, query) {
    const cached = window.__supaCache.get(cacheKey, CACHE_TTL_MS);
    if (cached) return cached;
    const headers = { apikey: cfg.SUPABASE_ANON_KEY, Authorization: `Bearer ${cfg.SUPABASE_ANON_KEY}` };
    const rows = await fetchAllPagesParallel(`${cfg.SUPABASE_URL}/rest/v1/${table}?${query}`, headers);
    window.__supaCache.set(cacheKey, rows);
    return rows;
  }

  function fetchTuribMisir() {
    return fetchPaginated(
      "summary-turib", "turib_bulletin",
      "select=trade_date,agirlikli_ortalama_fiyat,islem_miktari_kg&enstruman_sinifi=eq.MISIR%201.SINIF&order=trade_date.asc"
    );
  }
  function fetchKtbMisir() {
    return fetchPaginated(
      "summary-ktb", "ktb_bulletin",
      "select=trade_date,grup_ort_fiyat,miktar&grup_adi=eq.M%C4%B1s%C4%B1r&order=trade_date.asc"
    );
  }
  function fetchGtbMisir() {
    return fetchPaginated(
      "summary-gtb", "gtb_fiyat",
      "select=trade_date,ort_fiyat&urun_adi=eq.MISIR%20%281.%20GRUP%20-%20NATUREL%29&order=trade_date.asc"
    );
  }
  // ETB: sadece dane mısır — "MISIR(SARI)" (silajlık/sap/tohumluk/cin gibi
  // diğer mısır ürünleri fiyatı çarpıtıyordu, canlıda görüldü). Aynı gün
  // birden çok satır (farklı satış şekli) varsa miktar-ağırlıklı
  // birleştirilir (etbDailyMap).
  function fetchEtbMisir() {
    return fetchPaginated(
      "summary-etb", "etb_fiyat",
      "select=trade_date,ort_fiyat,toplam_kilo&birim=eq.KG&urun_adi=eq.MISIR%28SARI%29&order=trade_date.asc,id.asc"
    );
  }
  function fetchTcmbRates() {
    return fetchPaginated("summary-tcmb", "tcmb_usd_try", "select=trade_date,forex_buying&order=trade_date.asc");
  }

  // TÜRİB günlük ağırlıklı ortalama — aynı gün birden çok LİDAŞ satırını
  // miktar-ağırlıklı birleştiriyor (TÜRİB sekmesindeki dailyWeightedSeries
  // ile aynı mantık). Kaynak TL/kg tutuyor, TL/ton'a çeviriyoruz (×1000).
  function turibDailyMap(rows) {
    const byDate = new Map();
    rows.forEach(r => {
      if (r.agirlikli_ortalama_fiyat == null || r.islem_miktari_kg == null) return;
      const e = byDate.get(r.trade_date) || { sumPriceKg: 0, sumKg: 0 };
      e.sumPriceKg += r.agirlikli_ortalama_fiyat * r.islem_miktari_kg;
      e.sumKg += r.islem_miktari_kg;
      byDate.set(r.trade_date, e);
    });
    const out = new Map();
    byDate.forEach((e, date) => { if (e.sumKg > 0) out.set(date, (e.sumPriceKg / e.sumKg) * 1000); });
    return out;
  }

  // KTB grup_ort_fiyat zaten kaynağın kendi hesapladığı günlük grup (Mısır
  // geneli, tüm sınıflar) ağırlıklı ortalaması — her sınıf satırında aynı
  // değer tekrarlanıyor, bu yüzden doğrudan kullanılabilir. TL/kg -> TL/ton.
  function ktbDailyMap(rows) {
    const out = new Map();
    rows.forEach(r => { if (r.grup_ort_fiyat != null) out.set(r.trade_date, r.grup_ort_fiyat * 1000); });
    return out;
  }

  function tcmbDailyMap(rows) {
    const out = new Map();
    rows.forEach(r => { if (r.forex_buying != null) out.set(r.trade_date, r.forex_buying); });
    return out;
  }

  // GTB'nin ort_fiyat'ı zaten TL/TON (UZTB/KTB/TÜRİB'in TL/kg'sinden farklı —
  // bkz. gtb/records.py), bu yüzden burada ×1000 YOK.
  function gtbDailyMap(rows) {
    const out = new Map();
    rows.forEach(r => { if (r.ort_fiyat != null) out.set(r.trade_date, r.ort_fiyat); });
    return out;
  }

  // ETB fiyatları TL/kg — miktar-ağırlıklı günlük ortalama, ×1000 TL/ton.
  function etbDailyMap(rows) {
    const byDate = new Map();
    rows.forEach(r => {
      if (r.ort_fiyat == null || !r.toplam_kilo) return;
      const e = byDate.get(r.trade_date) || { sumPriceKg: 0, sumKg: 0 };
      e.sumPriceKg += r.ort_fiyat * r.toplam_kilo;
      e.sumKg += r.toplam_kilo;
      byDate.set(r.trade_date, e);
    });
    const out = new Map();
    byDate.forEach((e, date) => { if (e.sumKg > 0) out.set(date, (e.sumPriceKg / e.sumKg) * 1000); });
    return out;
  }

  // Tüm tarihlerin birleşimi (TÜRİB ∪ KTB ∪ GTB ∪ ETB) üzerinde, her satıra o
  // günün (ya da TCMB tatildeyse bir önceki iş gününden taşınan) dolar
  // kurunu eşliyor.
  function buildMerged(turibMap, ktbMap, gtbMap, etbMap, usdMap) {
    const dates = [...new Set([...turibMap.keys(), ...ktbMap.keys(), ...gtbMap.keys(), ...etbMap.keys()])].sort();
    let lastUsd = null;
    return dates.map(date => {
      if (usdMap.has(date)) lastUsd = usdMap.get(date);
      const usd = lastUsd;
      const turibTl = turibMap.get(date) ?? null;
      const ktbTl = ktbMap.get(date) ?? null;
      const gtbTl = gtbMap.get(date) ?? null;
      const etbTl = etbMap.get(date) ?? null;
      return {
        date, usd, turibTl, ktbTl, gtbTl, etbTl,
        turibUsd: (turibTl != null && usd) ? turibTl / usd : null,
        ktbUsd: (ktbTl != null && usd) ? ktbTl / usd : null,
        gtbUsd: (gtbTl != null && usd) ? gtbTl / usd : null,
        etbUsd: (etbTl != null && usd) ? etbTl / usd : null,
      };
    });
  }

  // ---------- küçük tooltip (diğer panellerle aynı görünüm) ----------
  function makeTooltip() {
    let el = document.querySelector(".tooltip");
    if (!el) { el = document.createElement("div"); el.className = "tooltip"; document.body.appendChild(el); }
    return el;
  }
  function showTooltip(evt, node) {
    const tip = makeTooltip();
    tip.textContent = ""; tip.appendChild(node);
    tip.style.opacity = "1";
    let x = evt.clientX + 14, y = evt.clientY + 14;
    tip.style.left = x + "px"; tip.style.top = y + "px";
    const rect = tip.getBoundingClientRect();
    if (rect.right > window.innerWidth) tip.style.left = (evt.clientX - rect.width - 14) + "px";
    if (rect.bottom > window.innerHeight) tip.style.top = (evt.clientY - rect.height - 14) + "px";
  }
  function hideTooltip() { const t = document.querySelector(".tooltip"); if (t) t.style.opacity = "0"; }

  function buildGappedPath(points, field, xScale, yScale) {
    let d = "";
    let drawing = false;
    points.forEach((p, i) => {
      const v = p[field];
      if (v == null) { drawing = false; return; }
      d += (drawing ? "L" : "M") + xScale(i) + "," + yScale(v) + " ";
      drawing = true;
    });
    return d.trim();
  }

  function renderLegend() {
    const el = document.getElementById("exchange-summary-legend");
    el.textContent = "";
    [[tt("legendTurib"), TURIB_COLOR], [tt("legendKtb"), KTB_COLOR], [tt("legendGtb"), GTB_COLOR], [tt("legendEtb"), ETB_COLOR]].forEach(([label, color]) => {
      const key = document.createElement("span");
      key.className = "key";
      const sw = document.createElement("span");
      sw.className = "swatch-line";
      sw.style.background = color; sw.style.borderColor = color;
      key.appendChild(sw);
      key.appendChild(document.createTextNode(label));
      el.appendChild(key);
    });
  }

  // tek grafikte iki seri (TÜRİB/KTB), para birimi state'ine göre TL veya
  // USD alanı çizilir — hover her zaman HER İKİ para birimini de gösterir.
  function drawChart(points, currency) {
    const svg = document.getElementById("exchange-summary-chart");
    svg.textContent = "";
    svg.setAttribute("viewBox", "0 0 " + CHART_W + " " + CHART_H);
    if (!points.length) {
      const t = document.createElementNS("http://www.w3.org/2000/svg", "text");
      t.setAttribute("x", PADL); t.setAttribute("y", CHART_H / 2); t.setAttribute("class", "axis-label");
      t.textContent = tt("noDataChart");
      svg.appendChild(t);
      return;
    }
    const turibField = currency === "usd" ? "turibUsd" : "turibTl";
    const ktbField = currency === "usd" ? "ktbUsd" : "ktbTl";
    const gtbField = currency === "usd" ? "gtbUsd" : "gtbTl";
    const etbField = currency === "usd" ? "etbUsd" : "etbTl";
    const xStep = points.length > 1 ? (CHART_W - PADL - PADR) / (points.length - 1) : 0;
    const xScale = i => points.length > 1 ? PADL + i * xStep : (PADL + (CHART_W - PADR)) / 2;
    const allVals = points.flatMap(p => [p[turibField], p[ktbField], p[gtbField], p[etbField]]).filter(v => v != null);
    if (!allVals.length) {
      const t = document.createElementNS("http://www.w3.org/2000/svg", "text");
      t.setAttribute("x", PADL); t.setAttribute("y", CHART_H / 2); t.setAttribute("class", "axis-label");
      t.textContent = currency === "usd" ? tt("noDataRangeUsd") : tt("noDataRange");
      svg.appendChild(t);
      return;
    }
    const minVal = Math.min(...allVals), maxVal = Math.max(...allVals);
    const span = maxVal - minVal || Math.abs(maxVal) || 1;
    const yPad = span * 0.1;
    const yScale = v => CHART_H - PADB - ((v - minVal + yPad) / (span + 2 * yPad)) * (CHART_H - PADB - PADT);

    for (let g = 0; g <= 3; g++) {
      const y = PADT + (g * (CHART_H - PADB - PADT)) / 3;
      const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
      line.setAttribute("class", "gridline");
      line.setAttribute("x1", PADL); line.setAttribute("x2", CHART_W - PADR);
      line.setAttribute("y1", y); line.setAttribute("y2", y);
      svg.appendChild(line);
      const t = document.createElementNS("http://www.w3.org/2000/svg", "text");
      t.setAttribute("x", PADL - 8); t.setAttribute("y", y + 3);
      t.setAttribute("text-anchor", "end"); t.setAttribute("class", "axis-label");
      const val = maxVal + yPad - (g * (span + 2 * yPad)) / 3;
      t.textContent = currency === "usd"
        ? "$" + Math.round(val).toLocaleString("en-US")
        : Math.round(val).toLocaleString(SUMMARY_LOCALES[lang]);
      svg.appendChild(t);
    }

    const minLabelGap = 56;
    const tickEvery = Math.max(1, Math.ceil(minLabelGap / Math.max(xStep, 1)));
    points.forEach((p, i) => {
      const isLast = i === points.length - 1;
      if (i % tickEvery !== 0 && !isLast) return;
      if (isLast && points.length > 1 && (points.length - 1) % tickEvery !== 0) {
        const prevShown = Math.floor((points.length - 1) / tickEvery) * tickEvery;
        if ((points.length - 1 - prevShown) * xStep < minLabelGap) return;
      }
      const t = document.createElementNS("http://www.w3.org/2000/svg", "text");
      t.setAttribute("x", xScale(i)); t.setAttribute("y", CHART_H - 5);
      t.setAttribute("text-anchor", "middle"); t.setAttribute("class", "axis-label");
      t.textContent = fmtDateShort(p.date);
      svg.appendChild(t);
    });

    const hoverLine = document.createElementNS("http://www.w3.org/2000/svg", "line");
    hoverLine.setAttribute("class", "baseline");
    hoverLine.setAttribute("y1", PADT); hoverLine.setAttribute("y2", CHART_H - PADB);
    hoverLine.style.opacity = "0";
    svg.appendChild(hoverLine);

    [[turibField, TURIB_COLOR], [ktbField, KTB_COLOR], [gtbField, GTB_COLOR], [etbField, ETB_COLOR]].forEach(([field, color]) => {
      const d = buildGappedPath(points, field, xScale, yScale);
      if (!d) return;
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute("d", d);
      path.setAttribute("stroke", color); path.setAttribute("stroke-width", "2.5");
      path.setAttribute("fill", "none"); path.setAttribute("stroke-linejoin", "round"); path.setAttribute("stroke-linecap", "round");
      svg.appendChild(path);
    });

    const hitLayer = document.createElementNS("http://www.w3.org/2000/svg", "g");
    points.forEach((p, i) => {
      const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
      const hitW = Math.max(xStep, 6);
      rect.setAttribute("x", xScale(i) - hitW / 2); rect.setAttribute("y", PADT);
      rect.setAttribute("width", hitW); rect.setAttribute("height", CHART_H - PADB - PADT);
      rect.setAttribute("fill", "transparent"); rect.style.cursor = "pointer";
      rect.tabIndex = 0;
      const showFn = evt => {
        hoverLine.setAttribute("x1", xScale(i)); hoverLine.setAttribute("x2", xScale(i));
        hoverLine.style.opacity = "1";
        const wrap = document.createElement("div");
        const ttl = document.createElement("div"); ttl.className = "ttl"; ttl.textContent = fmtDateFull(p.date);
        wrap.appendChild(ttl);
        const addRow = (label, tl, usd) => {
          if (tl == null) return;
          const row = document.createElement("div"); row.className = "row";
          const l = document.createElement("span"); l.textContent = label + ": ";
          const v = document.createElement("span"); v.className = "val";
          v.textContent = fmtPriceTon(tl) + (usd != null ? " (" + fmtUsdTon(usd) + ")" : "");
          row.appendChild(l); row.appendChild(v);
          wrap.appendChild(row);
        };
        addRow(tt("tooltipTurib"), p.turibTl, p.turibUsd);
        addRow(tt("tooltipKtb"), p.ktbTl, p.ktbUsd);
        addRow(tt("tooltipGtb"), p.gtbTl, p.gtbUsd);
        addRow(tt("tooltipEtb"), p.etbTl, p.etbUsd);
        if (p.usd != null) {
          const row = document.createElement("div"); row.className = "row";
          const l = document.createElement("span"); l.textContent = tt("tooltipUsd") + ": ";
          const v = document.createElement("span"); v.className = "val"; v.textContent = fmtUsdTry(p.usd);
          row.appendChild(l); row.appendChild(v);
          wrap.appendChild(row);
        }
        showTooltip(evt, wrap);
      };
      rect.addEventListener("pointermove", showFn);
      rect.addEventListener("focus", showFn);
      rect.addEventListener("pointerleave", () => { hoverLine.style.opacity = "0"; hideTooltip(); });
      rect.addEventListener("blur", () => { hoverLine.style.opacity = "0"; hideTooltip(); });
      rect.addEventListener("click", () => selectDay(p.date));
      hitLayer.appendChild(rect);
    });
    svg.appendChild(hitLayer);
  }

  function renderKpis(points, currency) {
    const el = document.getElementById("exchange-summary-kpi-row");
    el.textContent = "";
    // selectedDate (grafik/tabloda tıklanan gün) varsa o günü, yoksa en
    // son günü gösterir — bkz. selectDay().
    const last = (selectedDate && points.find(p => p.date === selectedDate)) || points[points.length - 1];
    const fmtSelected = v => currency === "usd" ? fmtUsdTon(v) : fmtPriceTon(v);
    const tiles = [
      [tt("kpiTurib"), last ? fmtSelected(currency === "usd" ? last.turibUsd : last.turibTl) : "—"],
      [tt("kpiKtb"), last ? fmtSelected(currency === "usd" ? last.ktbUsd : last.ktbTl) : "—"],
      [tt("kpiGtb"), last ? fmtSelected(currency === "usd" ? last.gtbUsd : last.gtbTl) : "—"],
      [tt("kpiEtb"), last ? fmtSelected(currency === "usd" ? last.etbUsd : last.etbTl) : "—"],
      [tt("kpiUsd"), last ? fmtUsdTry(last.usd) : "—"],
    ];
    tiles.forEach(([label, value]) => {
      const tile = document.createElement("div");
      tile.className = "stat-tile";
      const l = document.createElement("div"); l.className = "label"; l.textContent = label;
      const v = document.createElement("div"); v.className = "value num"; v.textContent = value;
      tile.appendChild(l); tile.appendChild(v);
      el.appendChild(tile);
    });
  }

  function exportCsv(points) {
    const cols = ["date", "usd", "turibTl", "turibUsd", "ktbTl", "ktbUsd", "gtbTl", "gtbUsd", "etbTl", "etbUsd"];
    const header = ["tarih", "usd_try", "turib_misir_tl_ton", "turib_misir_usd_ton", "ktb_misir_tl_ton", "ktb_misir_usd_ton", "gtb_misir_tl_ton", "gtb_misir_usd_ton", "etb_misir_tl_ton", "etb_misir_usd_ton"];
    const esc = v => {
      const s = v == null ? "" : String(v);
      return /[",\n;]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const lines = [header.join(";")].concat(points.map(p => cols.map(c => esc(p[c])).join(";")));
    const blob = new Blob(["﻿" + lines.join("\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "ticaret-borsasi-ozet-" + new Date().toISOString().slice(0, 10) + ".csv";
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function renderTable(points, rowLimit, page) {
    const tbody = document.getElementById("exchange-summary-tbody");
    tbody.textContent = "";
    const sorted = [...points].sort((a, b) => b.date.localeCompare(a.date));
    const info = paginateRows(sorted, page, rowLimit);
    exchangePage = info.page;
    info.slice.forEach(p => {
      const tr = document.createElement("tr");
      tr.style.cursor = "pointer";
      tr.title = tt("selectedDayPrefix") + fmtDateFull(p.date);
      tr.addEventListener("click", () => selectDay(p.date));
      const cells = [
        fmtDateFull(p.date),
        fmtUsdTry(p.usd),
        fmtPriceTon(p.turibTl), fmtUsdTon(p.turibUsd),
        fmtPriceTon(p.ktbTl), fmtUsdTon(p.ktbUsd),
        fmtPriceTon(p.gtbTl), fmtUsdTon(p.gtbUsd),
        fmtPriceTon(p.etbTl), fmtUsdTon(p.etbUsd),
      ];
      cells.forEach((text, i) => {
        const td = document.createElement("td");
        if (i > 0) td.className = "num-col";
        td.textContent = text;
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    });
    updatePagerUI("exchange-summary", info);
  }

  let merged = [];
  let currency = "try";
  let rowLimit = 10;
  let exchangePage = 0;
  let dateStart = null;
  let dateEnd = null;
  let selectedDate = null;

  // Grafik/tablo/KPI seçili tarih aralığına göre filtrelenmiş veriyi
  // kullanır; "Son veri" rozeti ve CSV dışa aktarım ayrı ele alınıyor
  // (bkz. updateAsofBadge ve export butonu — diğer panellerle aynı mantık).
  function filteredMerged() {
    return merged.filter(p => {
      if (dateStart && p.date < dateStart) return false;
      if (dateEnd && p.date > dateEnd) return false;
      return true;
    });
  }

  // Grafikte/tabloda bir güne TIKLANINCA o günü "seçili gün" yapıp üstteki
  // banner+KPI'larda sabitliyoruz (hover her zaman geçici tooltip gösterir) —
  // kullanıcının talebi: "tıkladığım günün bilgileri yukarıda yazılsın".
  function selectDay(date) {
    selectedDate = date;
    updateSelectedDayBanner();
    renderKpis(filteredMerged(), currency);
  }

  function updateSelectedDayBanner() {
    const bar = document.getElementById("exchange-summary-selected-day");
    const text = document.getElementById("exchange-summary-selected-day-text");
    if (!selectedDate) { bar.hidden = true; return; }
    bar.hidden = false;
    text.textContent = tt("selectedDayPrefix") + fmtDateFull(selectedDate);
  }

  function renderAll() {
    exchangePage = 0; // filtre değişince sayfa 1'e dönülür — eski sayfa artık anlamsız
    const rows = filteredMerged();
    // seçili gün artık görünür aralığın dışında kalıyorsa sıfırla
    if (selectedDate && !rows.some(p => p.date === selectedDate)) { selectedDate = null; updateSelectedDayBanner(); }
    renderKpis(rows, currency);
    renderLegend();
    drawChart(rows, currency);
    renderTable(rows, rowLimit, exchangePage);
  }

  function buildDateControls() {
    const startInput = document.getElementById("exchange-summary-date-start");
    const endInput = document.getElementById("exchange-summary-date-end");
    if (!merged.length) { renderAll(); return; }
    const allDates = merged.map(p => p.date).sort();
    const minDate = allDates[0], maxDate = allDates[allDates.length - 1];
    startInput.min = minDate; startInput.max = maxDate;
    endInput.min = minDate; endInput.max = maxDate;
    startInput.value = minDate; endInput.value = maxDate;

    function setActivePreset(btn) {
      document.querySelectorAll("#exchange-summary-period-presets .seg").forEach(b => b.classList.toggle("active", b === btn));
    }

    function applyPreset(preset) {
      if (preset === "all") {
        dateStart = null; dateEnd = null;
        startInput.value = minDate; endInput.value = maxDate;
      } else {
        const end = new Date(maxDate + "T00:00:00");
        const start = new Date(end);
        start.setDate(start.getDate() - Number(preset) + 1);
        const startIso = start.toISOString().slice(0, 10);
        dateStart = startIso < minDate ? minDate : startIso;
        dateEnd = maxDate;
        startInput.value = dateStart; endInput.value = dateEnd;
      }
      renderAll();
    }

    document.querySelectorAll("#exchange-summary-period-presets .seg").forEach(btn => {
      btn.addEventListener("click", () => { setActivePreset(btn); applyPreset(btn.dataset.preset); });
    });
    startInput.addEventListener("change", () => {
      dateStart = startInput.value || null;
      setActivePreset(null);
      renderAll();
    });
    endInput.addEventListener("change", () => {
      dateEnd = endInput.value || null;
      setActivePreset(null);
      renderAll();
    });

    // Varsayılan "Son 90 Gün" — kullanıcının açık talebi: tüm borsa
    // panellerinde standart/tutarlı tek bir varsayılan pencere ("Tüm
    // Zamanlar" hâlâ tek tıkla erişilebilir, geçmiş veri gizlenmiyor).
    setActivePreset(document.querySelector('#exchange-summary-period-presets .seg[data-preset="90"]'));
    applyPreset("90");
  }

  // Özet'in TEK alt sekme olması + içinde Mısır/Ayçiçek arasında geçiş —
  // kullanıcının talebi: "özet sekmesinin içinde mısır ayçiçiği olarak
  // yaz" (ayrı bir üst sekme DEĞİL, bu sekmenin kendi filtre satırında
  // bir geçiş düğmesi). Ayçiçek bölümü Ayçiçek IIFE'sinin kendi
  // window.__aycicekSummaryTab.onActivate()'i ile tembel yükleniyor.
  document.getElementById("exchange-summary-commodity-toggle").querySelectorAll(".seg").forEach(btn => {
    btn.addEventListener("click", () => {
      document.getElementById("exchange-summary-commodity-toggle").querySelectorAll(".seg").forEach(b => b.classList.toggle("active", b === btn));
      const showAycicek = btn.dataset.commodity === "aycicek";
      document.getElementById("exchange-summary-section").hidden = showAycicek;
      document.getElementById("exchange-summary-aycicek-section").hidden = !showAycicek;
      if (showAycicek) {
        window.__aycicekSummaryTab && window.__aycicekSummaryTab.onActivate();
        window.__updateStatusFromCache(["summary-aycicek-uztb", "summary-aycicek-ctb", "summary-aycicek-ptb", "summary-tcmb"]);
      } else {
        window.__updateStatusFromCache(SUMMARY_CACHE_KEYS);
      }
    });
  });

  document.getElementById("exchange-currency-toggle").querySelectorAll(".seg").forEach(btn => {
    btn.addEventListener("click", () => {
      currency = btn.dataset.currency;
      document.getElementById("exchange-currency-toggle").querySelectorAll(".seg").forEach(b => b.classList.toggle("active", b === btn));
      const rows = filteredMerged();
      renderKpis(rows, currency);
      drawChart(rows, currency);
    });
  });
  document.getElementById("exchange-summary-row-limit").querySelectorAll(".seg").forEach(btn => {
    btn.addEventListener("click", () => {
      rowLimit = Number(btn.dataset.limit);
      exchangePage = 0;
      document.getElementById("exchange-summary-row-limit").querySelectorAll(".seg").forEach(b => b.classList.toggle("active", b === btn));
      renderTable(filteredMerged(), rowLimit, exchangePage);
    });
  });
  document.getElementById("exchange-summary-page-prev").addEventListener("click", () => {
    exchangePage -= 1;
    renderTable(filteredMerged(), rowLimit, exchangePage);
  });
  document.getElementById("exchange-summary-page-next").addEventListener("click", () => {
    exchangePage += 1;
    renderTable(filteredMerged(), rowLimit, exchangePage);
  });
  document.getElementById("exchange-summary-export-btn").addEventListener("click", () => {
    const rows = filteredMerged();
    if (!rows.length) return;
    exportCsv(rows);
  });
  document.getElementById("exchange-summary-selected-day-clear").addEventListener("click", () => {
    selectedDate = null;
    updateSelectedDayBanner();
    renderKpis(filteredMerged(), currency);
  });

  function updateAsofBadge() {
    const badge = document.getElementById("exchange-summary-asof-badge");
    badge.textContent = merged.length ? tt("asofPrefix") + fmtDateFull(merged[merged.length - 1].date) : tt("asofNoData");
  }

  // Dil değişince sabit metinler (banner/başlıklar/tablo başlıkları/buton/
  // pager) yeniden yazılır, veri varsa grafik/legend/KPI/tablo da tt()
  // ile yeniden render edilir — TÜRİB/KTB/TCMB/USD/TRY kurum/kod
  // kısaltmaları özel isim sayılıp hiçbir dilde değiştirilmiyor.
  function applyLanguage(newLang) {
    lang = newLang;
    document.getElementById("exchange-summary-banner-strong").textContent = tt("bannerStrong");
    document.getElementById("exchange-summary-banner-body").textContent = tt("bannerBody");
    document.getElementById("exchange-summary-chart-title").textContent = tt("chartTitle");
    document.getElementById("exchange-summary-table-title").textContent = tt("tableTitle");
    document.getElementById("exchange-summary-label-commodity").textContent = tt("commodityLabel");
    document.querySelector('#exchange-summary-commodity-toggle .seg[data-commodity="misir"]').textContent = tt("commodityMisir");
    document.querySelector('#exchange-summary-commodity-toggle .seg[data-commodity="aycicek"]').textContent = tt("commodityAycicek");
    document.getElementById("exchange-summary-label-daterange").textContent = tt("labelDateRange");
    document.getElementById("exchange-summary-label-quickselect").textContent = tt("labelQuickSelect");
    document.querySelector('#exchange-summary-period-presets .seg[data-preset="30"]').textContent = tt("preset30");
    document.querySelector('#exchange-summary-period-presets .seg[data-preset="90"]').textContent = tt("preset90");
    document.querySelector('#exchange-summary-period-presets .seg[data-preset="all"]').textContent = tt("presetAll");
    document.getElementById("exchange-summary-th-date").textContent = tt("thDate");
    document.getElementById("exchange-summary-th-usd").textContent = tt("thUsd");
    document.getElementById("exchange-summary-th-turib-tl").textContent = tt("thTuribTl");
    document.getElementById("exchange-summary-th-turib-usd").textContent = tt("thTuribUsd");
    document.getElementById("exchange-summary-th-ktb-tl").textContent = tt("thKtbTl");
    document.getElementById("exchange-summary-th-ktb-usd").textContent = tt("thKtbUsd");
    document.getElementById("exchange-summary-th-gtb-tl").textContent = tt("thGtbTl");
    document.getElementById("exchange-summary-th-gtb-usd").textContent = tt("thGtbUsd");
    document.getElementById("exchange-summary-th-etb-tl").textContent = tt("thEtbTl");
    document.getElementById("exchange-summary-th-etb-usd").textContent = tt("thEtbUsd");
    document.getElementById("exchange-summary-export-btn").textContent = tt("exportBtn");
    document.getElementById("exchange-summary-page-prev").title = tt("prevPageTitle");
    document.getElementById("exchange-summary-page-next").title = tt("nextPageTitle");
    document.getElementById("exchange-summary-label-selectedday").textContent = tt("selectedDayLabel");
    document.getElementById("exchange-summary-selected-day-clear").textContent = tt("backToToday");
    updateAsofBadge();
    updateSelectedDayBanner();
    renderAll();
  }
  window.__registerI18nPanel(applyLanguage);

  const SUMMARY_CACHE_KEYS = ["summary-turib", "summary-ktb", "summary-gtb", "summary-etb", "summary-tcmb"];

  let loaded = false;
  window.__tabManager.register("tab-exchange", "exchange-panel", () => {
    window.__updateStatusFromCache(SUMMARY_CACHE_KEYS);
    if (loaded) return;
    loaded = true;
    Promise.all([fetchTuribMisir(), fetchKtbMisir(), fetchGtbMisir(), fetchEtbMisir(), fetchTcmbRates()])
      .then(([turibRows, ktbRows, gtbRows, etbRows, tcmbRows]) => {
        window.__updateStatusFromCache(SUMMARY_CACHE_KEYS);
        lang = window.__appLang || "tr";
        merged = buildMerged(turibDailyMap(turibRows), ktbDailyMap(ktbRows), gtbDailyMap(gtbRows), etbDailyMap(etbRows), tcmbDailyMap(tcmbRows));
        updateAsofBadge();
        buildDateControls(); // "Son 90 Gün" varsayılanını uygular ve renderAll() çağırır
      })
      .catch(err => {
        console.error(err);
        loaded = false; // sekmeye tekrar gelinince yeniden denensin
        document.getElementById("exchange-summary-asof-badge").textContent = tt("asofError");
      });
  });

  // ---------- Ticaret Borsası alt sekmesi: Özet / TÜRİB / UZTB / KTB / GTB / PTB / ETB / EDTB ----------
  // Tek-emtialı günlük özet borsaları (uztb/gtb/ptb/etb/edtb) hepsi aynı
  // initDailySummaryBorsaPanel fabrikasından geldiği için window.__<id>Tab
  // sözleşmesi ortak — burada tekrar etmemek için küçük bir yardımcıyla kaydediliyor.
  function dailyBorsaSubtab(id) {
    return { tabId: `subtab-${id}`, sectionId: `${id}-section`, onActivate: () => { window[`__${id}Tab`] && window[`__${id}Tab`].onActivate(); window.__updateStatusFromCache(id); } };
  }
  const EXCHANGE_SUBTABS = {
    // Özet (Mısır/Ayçiçek) artık TEK bir alt sekme — ikisi arasında geçiş
    // üstteki alt sekme çubuğunda değil, bu bölümün kendi "Ürün" geçiş
    // düğmesiyle (aşağıdaki commodity-toggle) yapılıyor.
    summary: { tabId: "subtab-summary", sectionId: "exchange-summary-outer", onActivate: () => window.__updateStatusFromCache(SUMMARY_CACHE_KEYS) },
    turib: { tabId: "subtab-turib", sectionId: "turib-section", onActivate: () => { window.__turibTab && window.__turibTab.onActivate(); window.__updateStatusFromCache("turib"); } },
    uztb: dailyBorsaSubtab("uztb"),
    ktb: { tabId: "subtab-ktb", sectionId: "ktb-section", onActivate: () => { window.__ktbTab && window.__ktbTab.onActivate(); window.__updateStatusFromCache("ktb"); } },
    gtb: dailyBorsaSubtab("gtb"),
    ptb: dailyBorsaSubtab("ptb"),
    etb: dailyBorsaSubtab("etb"),
    edtb: dailyBorsaSubtab("edtb"),
    ctb: dailyBorsaSubtab("ctb"),
  };
  Object.entries(EXCHANGE_SUBTABS).forEach(([key, cfgSub]) => {
    document.getElementById(cfgSub.tabId).addEventListener("click", () => showExchangeSubtab(key));
  });
  function showExchangeSubtab(which) {
    Object.entries(EXCHANGE_SUBTABS).forEach(([key, cfgSub]) => {
      const isActive = key === which;
      document.getElementById(cfgSub.tabId).classList.toggle("active", isActive);
      document.getElementById(cfgSub.tabId).setAttribute("aria-selected", String(isActive));
      document.getElementById(cfgSub.sectionId).hidden = !isActive;
      if (isActive && cfgSub.onActivate) cfgSub.onActivate();
    });
  }
})();

// ---------------------------------------------------------------------------
// Ayçiçek Özet alt sekmesi — Mısır Özet'in (yukarıdaki IIFE) birebir aynı
// yapısı, kaynakları UZTB/ÇTB/PTB'ye çevrilmiş hali. Kullanıcının açık
// talebi: "özet kısmında mısır ve ayçiçeği olarak iki sayfa aç, hem mısır
// hem de ayçiçek için fiyat vereceğiz". ÇTB'de iki ayçiçek varyantı var
// (YAĞLIK AYÇİÇEĞİ: 80 satır, taze; STANDART DIŞI AYÇİÇEK: 36 satır) —
// daha standart/taze olan YAĞLIK AYÇİÇEĞİ seçildi. PTB'de tek varyant var
// (STANDART DIŞI AYÇİÇEĞİ(YAĞLIK)) ama kaynakta çok seyrek işlem görüyor
// (sadece birkaç satır) — bu bir hata değil, ayçiçek ticareti mısıra göre
// çok daha mevsimsel/düşük hacimli, banner'da kullanıcıya açıkça belirtildi.
(function () {
  "use strict";

  const cfg = window.TUIK_DASHBOARD_CONFIG;
  const UZTB_COLOR = "var(--series-import)";
  const CTB_COLOR = "var(--cat-5)";
  const PTB_COLOR = "var(--cat-4)";
  const EDTB_COLOR = "var(--cat-8)";
  const CHART_W = 960, CHART_H = 260, PADL = 70, PADR = 20, PADT = 16, PADB = 28;

  const SUMMARY_LOCALES = { tr: "tr-TR", en: "en-US", ru: "ru-RU" };
  const SUMMARY_STRINGS = {
    tr: {
      chartTitle: "Ayçiçek fiyat eğilimi", tableTitle: "Günlük veriler",
      labelDateRange: "Tarih Aralığı", labelQuickSelect: "Hızlı seçim",
      preset30: "Son 30 Gün", preset90: "Son 90 Gün", presetAll: "Tüm Zamanlar",
      legendUztb: "UZTB Ayçiçek", legendCtb: "ÇTB Ayçiçek (Yağlık)", legendPtb: "PTB Ayçiçek (Standart Dışı)", legendEdtb: "EDTB Ayçiçek (Yağlık)",
      kpiUztb: "UZTB Ayçiçek (son)", kpiCtb: "ÇTB Ayçiçek (son)", kpiPtb: "PTB Ayçiçek (son)", kpiEdtb: "EDTB Ayçiçek (son)", kpiUsd: "USD/TRY (TCMB, son)",
      thDate: "Tarih", thUsd: "USD/TRY (TCMB)",
      thUztbTl: "UZTB Ayçiçek (TL/ton)", thUztbUsd: "UZTB Ayçiçek (USD/ton)",
      thCtbTl: "ÇTB Ayçiçek (TL/ton)", thCtbUsd: "ÇTB Ayçiçek (USD/ton)",
      thPtbTl: "PTB Ayçiçek (TL/ton)", thPtbUsd: "PTB Ayçiçek (USD/ton)",
      thEdtbTl: "EDTB Ayçiçek (TL/ton)", thEdtbUsd: "EDTB Ayçiçek (USD/ton)",
      exportBtn: "Excel'e aktar (CSV)", prevPageTitle: "Önceki sayfa", nextPageTitle: "Sonraki sayfa",
      noDataChart: "Henüz veri yok.", noDataRangeUsd: "Bu aralıkta USD kuru eşleşen veri yok.", noDataRange: "Bu aralıkta veri yok.",
      tooltipUztb: "UZTB Ayçiçek", tooltipCtb: "ÇTB Ayçiçek", tooltipPtb: "PTB Ayçiçek", tooltipEdtb: "EDTB Ayçiçek", tooltipUsd: "USD/TRY",
      asofPrefix: "Son veri: ", asofNoData: "Veri yok", asofError: "Veri çekilemedi", asofLoading: "Yükleniyor…",
      priceSuffix: " TL/ton",
      selectedDayLabel: "Seçili Gün", selectedDayPrefix: "Seçili gün: ", backToToday: "✕",
    },
    en: {
      chartTitle: "Sunflower price trend", tableTitle: "Daily data",
      labelDateRange: "Date Range", labelQuickSelect: "Quick select",
      preset30: "Last 30 Days", preset90: "Last 90 Days", presetAll: "All Time",
      legendUztb: "UZTB Sunflower", legendCtb: "ÇTB Sunflower (Oil-type)", legendPtb: "PTB Sunflower (Off-standard)", legendEdtb: "EDTB Sunflower (Oil-type)",
      kpiUztb: "UZTB Sunflower (latest)", kpiCtb: "ÇTB Sunflower (latest)", kpiPtb: "PTB Sunflower (latest)", kpiEdtb: "EDTB Sunflower (latest)", kpiUsd: "USD/TRY (TCMB, latest)",
      thDate: "Date", thUsd: "USD/TRY (TCMB)",
      thUztbTl: "UZTB Sunflower (TRY/ton)", thUztbUsd: "UZTB Sunflower (USD/ton)",
      thCtbTl: "ÇTB Sunflower (TRY/ton)", thCtbUsd: "ÇTB Sunflower (USD/ton)",
      thPtbTl: "PTB Sunflower (TRY/ton)", thPtbUsd: "PTB Sunflower (USD/ton)",
      thEdtbTl: "EDTB Sunflower (TRY/ton)", thEdtbUsd: "EDTB Sunflower (USD/ton)",
      exportBtn: "Export to Excel (CSV)", prevPageTitle: "Previous page", nextPageTitle: "Next page",
      noDataChart: "No data yet.", noDataRangeUsd: "No USD-matched data in this range.", noDataRange: "No data in this range.",
      tooltipUztb: "UZTB Sunflower", tooltipCtb: "ÇTB Sunflower", tooltipPtb: "PTB Sunflower", tooltipEdtb: "EDTB Sunflower", tooltipUsd: "USD/TRY",
      asofPrefix: "Latest data: ", asofNoData: "No data", asofError: "Failed to fetch data", asofLoading: "Loading…",
      priceSuffix: " TRY/ton",
      selectedDayLabel: "Selected Day", selectedDayPrefix: "Selected day: ", backToToday: "✕",
    },
    ru: {
      chartTitle: "Динамика цены на подсолнечник", tableTitle: "Суточные данные",
      labelDateRange: "Период", labelQuickSelect: "Быстрый выбор",
      preset30: "Последние 30 дней", preset90: "Последние 90 дней", presetAll: "Всё время",
      legendUztb: "UZTB Подсолнечник", legendCtb: "ÇTB Подсолнечник (масличный)", legendPtb: "PTB Подсолнечник (нестандарт)", legendEdtb: "EDTB Подсолнечник (масличный)",
      kpiUztb: "UZTB Подсолнечник (посл.)", kpiCtb: "ÇTB Подсолнечник (посл.)", kpiPtb: "PTB Подсолнечник (посл.)", kpiEdtb: "EDTB Подсолнечник (посл.)", kpiUsd: "USD/TRY (TCMB, посл.)",
      thDate: "Дата", thUsd: "USD/TRY (TCMB)",
      thUztbTl: "UZTB Подсолнечник (TRY/т)", thUztbUsd: "UZTB Подсолнечник (USD/т)",
      thCtbTl: "ÇTB Подсолнечник (TRY/т)", thCtbUsd: "ÇTB Подсолнечник (USD/т)",
      thPtbTl: "PTB Подсолнечник (TRY/т)", thPtbUsd: "PTB Подсолнечник (USD/т)",
      thEdtbTl: "EDTB Подсолнечник (TRY/т)", thEdtbUsd: "EDTB Подсолнечник (USD/т)",
      exportBtn: "Экспорт в Excel (CSV)", prevPageTitle: "Предыдущая страница", nextPageTitle: "Следующая страница",
      noDataChart: "Пока нет данных.", noDataRangeUsd: "В этом диапазоне нет данных с курсом USD.", noDataRange: "Нет данных в этом диапазоне.",
      tooltipUztb: "UZTB Подсолнечник", tooltipCtb: "ÇTB Подсолнечник", tooltipPtb: "PTB Подсолнечник", tooltipEdtb: "EDTB Подсолнечник", tooltipUsd: "USD/TRY",
      asofPrefix: "Данные на: ", asofNoData: "Нет данных", asofError: "Не удалось загрузить данные", asofLoading: "Загрузка…",
      priceSuffix: " TRY/т",
      selectedDayLabel: "Выбранный день", selectedDayPrefix: "Выбранный день: ", backToToday: "✕",
    },
  };
  let lang = "tr";
  function tt(key) { return SUMMARY_STRINGS[lang][key]; }

  function fmtPriceTon(v) {
    if (v == null || isNaN(v)) return "—";
    return v.toLocaleString(SUMMARY_LOCALES[lang], { minimumFractionDigits: 0, maximumFractionDigits: 0 }) + tt("priceSuffix");
  }
  function fmtUsdTon(v) {
    if (v == null || isNaN(v)) return "—";
    return "$" + v.toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 0 }) + "/ton";
  }
  function fmtUsdTry(v) {
    if (v == null || isNaN(v)) return "—";
    return v.toLocaleString(SUMMARY_LOCALES[lang], { minimumFractionDigits: 4, maximumFractionDigits: 4 });
  }
  function fmtDateShort(iso) {
    return new Date(iso + "T00:00:00").toLocaleDateString(SUMMARY_LOCALES[lang], { day: "2-digit", month: "short" });
  }
  function fmtDateFull(iso) {
    return new Date(iso + "T00:00:00").toLocaleDateString(SUMMARY_LOCALES[lang], { day: "numeric", month: "long", year: "numeric" });
  }

  const CACHE_TTL_MS = 3 * 60 * 60 * 1000;

  async function fetchPaginated(cacheKey, table, query) {
    const cached = window.__supaCache.get(cacheKey, CACHE_TTL_MS);
    if (cached) return cached;
    const headers = { apikey: cfg.SUPABASE_ANON_KEY, Authorization: `Bearer ${cfg.SUPABASE_ANON_KEY}` };
    const rows = await fetchAllPagesParallel(`${cfg.SUPABASE_URL}/rest/v1/${table}?${query}`, headers);
    window.__supaCache.set(cacheKey, rows);
    return rows;
  }

  function fetchUztbAycicek() {
    return fetchPaginated("summary-aycicek-uztb", "uztb_fiyat", "select=trade_date,ort_fiyat&urun_adi=eq.AY%C3%87%C4%B0%C3%87EK&order=trade_date.asc");
  }
  function fetchCtbAycicek() {
    return fetchPaginated("summary-aycicek-ctb", "ctb_fiyat", "select=trade_date,ort_fiyat&urun_adi=eq.YA%C4%9ELIK%20AY%C3%87%C4%B0%C3%87E%C4%9E%C4%B0&order=trade_date.asc");
  }
  function fetchPtbAycicek() {
    return fetchPaginated("summary-aycicek-ptb", "ptb_fiyat", "select=trade_date,ort_fiyat&urun_adi=eq.STANDART%20DI%C5%9EI%20AY%C3%87%C4%B0%C3%87E%C4%9E%C4%B0%28YA%C4%9ELIK%29&order=trade_date.asc");
  }
  // EDTB: Yağlık Ayçiçekler grubunun (tüm sınıflar) günlük ağırlıklı
  // ortalaması — tabloda tek ürün, TL/kg.
  function fetchEdtbAycicek() {
    return fetchPaginated("summary-aycicek-edtb", "edtb_fiyat", "select=trade_date,ort_fiyat&order=trade_date.asc");
  }
  // Mısır Özet panelindeki fetchTcmbRates ile AYNI tablo/sorgu/cache-key —
  // Mısır sekmesi daha önce çekmişse burada network isteği tekrarlanmıyor
  // (window.__supaCache anahtara göre paylaşılan global bir önbellek).
  function fetchTcmbRates() {
    return fetchPaginated("summary-tcmb", "tcmb_usd_try", "select=trade_date,forex_buying&order=trade_date.asc");
  }

  // Üçü de kaynakta TL/KG tutuyor (GTB'nin aksine) — TL/ton'a çevirmek için ×1000.
  function dailyMap(rows) {
    const out = new Map();
    rows.forEach(r => { if (r.ort_fiyat != null) out.set(r.trade_date, r.ort_fiyat * 1000); });
    return out;
  }
  function tcmbDailyMap(rows) {
    const out = new Map();
    rows.forEach(r => { if (r.forex_buying != null) out.set(r.trade_date, r.forex_buying); });
    return out;
  }

  function buildMerged(uztbMap, ctbMap, ptbMap, edtbMap, usdMap) {
    const dates = [...new Set([...uztbMap.keys(), ...ctbMap.keys(), ...ptbMap.keys(), ...edtbMap.keys()])].sort();
    let lastUsd = null;
    return dates.map(date => {
      if (usdMap.has(date)) lastUsd = usdMap.get(date);
      const usd = lastUsd;
      const uztbTl = uztbMap.get(date) ?? null;
      const ctbTl = ctbMap.get(date) ?? null;
      const ptbTl = ptbMap.get(date) ?? null;
      const edtbTl = edtbMap.get(date) ?? null;
      return {
        date, usd, uztbTl, ctbTl, ptbTl, edtbTl,
        uztbUsd: (uztbTl != null && usd) ? uztbTl / usd : null,
        ctbUsd: (ctbTl != null && usd) ? ctbTl / usd : null,
        ptbUsd: (ptbTl != null && usd) ? ptbTl / usd : null,
        edtbUsd: (edtbTl != null && usd) ? edtbTl / usd : null,
      };
    });
  }

  function makeTooltip() {
    let el = document.querySelector(".tooltip");
    if (!el) { el = document.createElement("div"); el.className = "tooltip"; document.body.appendChild(el); }
    return el;
  }
  function showTooltip(evt, node) {
    const tip = makeTooltip();
    tip.textContent = ""; tip.appendChild(node);
    tip.style.opacity = "1";
    let x = evt.clientX + 14, y = evt.clientY + 14;
    tip.style.left = x + "px"; tip.style.top = y + "px";
    const rect = tip.getBoundingClientRect();
    if (rect.right > window.innerWidth) tip.style.left = (evt.clientX - rect.width - 14) + "px";
    if (rect.bottom > window.innerHeight) tip.style.top = (evt.clientY - rect.height - 14) + "px";
  }
  function hideTooltip() { const t = document.querySelector(".tooltip"); if (t) t.style.opacity = "0"; }

  function buildGappedPath(points, field, xScale, yScale) {
    let d = "";
    let drawing = false;
    points.forEach((p, i) => {
      const v = p[field];
      if (v == null) { drawing = false; return; }
      d += (drawing ? "L" : "M") + xScale(i) + "," + yScale(v) + " ";
      drawing = true;
    });
    return d.trim();
  }

  function renderLegend() {
    const el = document.getElementById("exchange-summary-aycicek-legend");
    el.textContent = "";
    [[tt("legendUztb"), UZTB_COLOR], [tt("legendCtb"), CTB_COLOR], [tt("legendPtb"), PTB_COLOR], [tt("legendEdtb"), EDTB_COLOR]].forEach(([label, color]) => {
      const key = document.createElement("span");
      key.className = "key";
      const sw = document.createElement("span");
      sw.className = "swatch-line";
      sw.style.background = color; sw.style.borderColor = color;
      key.appendChild(sw);
      key.appendChild(document.createTextNode(label));
      el.appendChild(key);
    });
  }

  // Grafikte bir noktaya TIKLANINCA o günü "seçili gün" yapıp üstteki
  // banner+KPI'larda sabitliyoruz (hover ise her zaman geçici tooltip
  // gösterir) — kullanıcının talebi: "tıkladığım günün bilgileri yukarıda
  // yazılsın".
  function selectDay(date) {
    selectedDate = date;
    updateSelectedDayBanner();
    renderKpis(filteredMerged(), currency);
  }

  function drawChart(points, currency) {
    const svg = document.getElementById("exchange-summary-aycicek-chart");
    svg.textContent = "";
    svg.setAttribute("viewBox", "0 0 " + CHART_W + " " + CHART_H);
    if (!points.length) {
      const t = document.createElementNS("http://www.w3.org/2000/svg", "text");
      t.setAttribute("x", PADL); t.setAttribute("y", CHART_H / 2); t.setAttribute("class", "axis-label");
      t.textContent = tt("noDataChart");
      svg.appendChild(t);
      return;
    }
    const uztbField = currency === "usd" ? "uztbUsd" : "uztbTl";
    const ctbField = currency === "usd" ? "ctbUsd" : "ctbTl";
    const ptbField = currency === "usd" ? "ptbUsd" : "ptbTl";
    const edtbField = currency === "usd" ? "edtbUsd" : "edtbTl";
    const xStep = points.length > 1 ? (CHART_W - PADL - PADR) / (points.length - 1) : 0;
    const xScale = i => points.length > 1 ? PADL + i * xStep : (PADL + (CHART_W - PADR)) / 2;
    const allVals = points.flatMap(p => [p[uztbField], p[ctbField], p[ptbField], p[edtbField]]).filter(v => v != null);
    if (!allVals.length) {
      const t = document.createElementNS("http://www.w3.org/2000/svg", "text");
      t.setAttribute("x", PADL); t.setAttribute("y", CHART_H / 2); t.setAttribute("class", "axis-label");
      t.textContent = currency === "usd" ? tt("noDataRangeUsd") : tt("noDataRange");
      svg.appendChild(t);
      return;
    }
    const minVal = Math.min(...allVals), maxVal = Math.max(...allVals);
    const span = maxVal - minVal || Math.abs(maxVal) || 1;
    const yPad = span * 0.1;
    const yScale = v => CHART_H - PADB - ((v - minVal + yPad) / (span + 2 * yPad)) * (CHART_H - PADB - PADT);

    for (let g = 0; g <= 3; g++) {
      const y = PADT + (g * (CHART_H - PADB - PADT)) / 3;
      const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
      line.setAttribute("class", "gridline");
      line.setAttribute("x1", PADL); line.setAttribute("x2", CHART_W - PADR);
      line.setAttribute("y1", y); line.setAttribute("y2", y);
      svg.appendChild(line);
      const t = document.createElementNS("http://www.w3.org/2000/svg", "text");
      t.setAttribute("x", PADL - 8); t.setAttribute("y", y + 3);
      t.setAttribute("text-anchor", "end"); t.setAttribute("class", "axis-label");
      const val = maxVal + yPad - (g * (span + 2 * yPad)) / 3;
      t.textContent = currency === "usd"
        ? "$" + Math.round(val).toLocaleString("en-US")
        : Math.round(val).toLocaleString(SUMMARY_LOCALES[lang]);
      svg.appendChild(t);
    }

    const minLabelGap = 56;
    const tickEvery = Math.max(1, Math.ceil(minLabelGap / Math.max(xStep, 1)));
    points.forEach((p, i) => {
      const isLast = i === points.length - 1;
      if (i % tickEvery !== 0 && !isLast) return;
      if (isLast && points.length > 1 && (points.length - 1) % tickEvery !== 0) {
        const prevShown = Math.floor((points.length - 1) / tickEvery) * tickEvery;
        if ((points.length - 1 - prevShown) * xStep < minLabelGap) return;
      }
      const t = document.createElementNS("http://www.w3.org/2000/svg", "text");
      t.setAttribute("x", xScale(i)); t.setAttribute("y", CHART_H - 5);
      t.setAttribute("text-anchor", "middle"); t.setAttribute("class", "axis-label");
      t.textContent = fmtDateShort(p.date);
      svg.appendChild(t);
    });

    const hoverLine = document.createElementNS("http://www.w3.org/2000/svg", "line");
    hoverLine.setAttribute("class", "baseline");
    hoverLine.setAttribute("y1", PADT); hoverLine.setAttribute("y2", CHART_H - PADB);
    hoverLine.style.opacity = "0";
    svg.appendChild(hoverLine);

    [[uztbField, UZTB_COLOR], [ctbField, CTB_COLOR], [ptbField, PTB_COLOR], [edtbField, EDTB_COLOR]].forEach(([field, color]) => {
      const d = buildGappedPath(points, field, xScale, yScale);
      if (!d) return;
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute("d", d);
      path.setAttribute("stroke", color); path.setAttribute("stroke-width", "2.5");
      path.setAttribute("fill", "none"); path.setAttribute("stroke-linejoin", "round"); path.setAttribute("stroke-linecap", "round");
      svg.appendChild(path);
    });

    const hitLayer = document.createElementNS("http://www.w3.org/2000/svg", "g");
    points.forEach((p, i) => {
      const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
      const hitW = Math.max(xStep, 6);
      rect.setAttribute("x", xScale(i) - hitW / 2); rect.setAttribute("y", PADT);
      rect.setAttribute("width", hitW); rect.setAttribute("height", CHART_H - PADB - PADT);
      rect.setAttribute("fill", "transparent"); rect.style.cursor = "pointer";
      rect.tabIndex = 0;
      const showFn = evt => {
        hoverLine.setAttribute("x1", xScale(i)); hoverLine.setAttribute("x2", xScale(i));
        hoverLine.style.opacity = "1";
        const wrap = document.createElement("div");
        const ttl = document.createElement("div"); ttl.className = "ttl"; ttl.textContent = fmtDateFull(p.date);
        wrap.appendChild(ttl);
        const addRow = (label, tl, usd) => {
          if (tl == null) return;
          const row = document.createElement("div"); row.className = "row";
          const l = document.createElement("span"); l.textContent = label + ": ";
          const v = document.createElement("span"); v.className = "val";
          v.textContent = fmtPriceTon(tl) + (usd != null ? " (" + fmtUsdTon(usd) + ")" : "");
          row.appendChild(l); row.appendChild(v);
          wrap.appendChild(row);
        };
        addRow(tt("tooltipUztb"), p.uztbTl, p.uztbUsd);
        addRow(tt("tooltipCtb"), p.ctbTl, p.ctbUsd);
        addRow(tt("tooltipPtb"), p.ptbTl, p.ptbUsd);
        addRow(tt("tooltipEdtb"), p.edtbTl, p.edtbUsd);
        if (p.usd != null) {
          const row = document.createElement("div"); row.className = "row";
          const l = document.createElement("span"); l.textContent = tt("tooltipUsd") + ": ";
          const v = document.createElement("span"); v.className = "val"; v.textContent = fmtUsdTry(p.usd);
          row.appendChild(l); row.appendChild(v);
          wrap.appendChild(row);
        }
        showTooltip(evt, wrap);
      };
      rect.addEventListener("pointermove", showFn);
      rect.addEventListener("focus", showFn);
      rect.addEventListener("pointerleave", () => { hoverLine.style.opacity = "0"; hideTooltip(); });
      rect.addEventListener("blur", () => { hoverLine.style.opacity = "0"; hideTooltip(); });
      rect.addEventListener("click", () => selectDay(p.date));
      hitLayer.appendChild(rect);
    });
    svg.appendChild(hitLayer);
  }

  function updateSelectedDayBanner() {
    const bar = document.getElementById("exchange-summary-aycicek-selected-day");
    const text = document.getElementById("exchange-summary-aycicek-selected-day-text");
    if (!selectedDate) { bar.hidden = true; return; }
    bar.hidden = false;
    text.textContent = tt("selectedDayPrefix") + fmtDateFull(selectedDate);
  }

  function renderKpis(points, currency) {
    const el = document.getElementById("exchange-summary-aycicek-kpi-row");
    el.textContent = "";
    const point = (selectedDate && points.find(p => p.date === selectedDate)) || points[points.length - 1];
    const fmtSelected = v => currency === "usd" ? fmtUsdTon(v) : fmtPriceTon(v);
    const tiles = [
      [tt("kpiUztb"), point ? fmtSelected(currency === "usd" ? point.uztbUsd : point.uztbTl) : "—"],
      [tt("kpiCtb"), point ? fmtSelected(currency === "usd" ? point.ctbUsd : point.ctbTl) : "—"],
      [tt("kpiPtb"), point ? fmtSelected(currency === "usd" ? point.ptbUsd : point.ptbTl) : "—"],
      [tt("kpiEdtb"), point ? fmtSelected(currency === "usd" ? point.edtbUsd : point.edtbTl) : "—"],
      [tt("kpiUsd"), point ? fmtUsdTry(point.usd) : "—"],
    ];
    tiles.forEach(([label, value]) => {
      const tile = document.createElement("div");
      tile.className = "stat-tile";
      const l = document.createElement("div"); l.className = "label"; l.textContent = label;
      const v = document.createElement("div"); v.className = "value num"; v.textContent = value;
      tile.appendChild(l); tile.appendChild(v);
      el.appendChild(tile);
    });
  }

  function exportCsv(points) {
    const cols = ["date", "usd", "uztbTl", "uztbUsd", "ctbTl", "ctbUsd", "ptbTl", "ptbUsd", "edtbTl", "edtbUsd"];
    const header = ["tarih", "usd_try", "uztb_aycicek_tl_ton", "uztb_aycicek_usd_ton", "ctb_aycicek_tl_ton", "ctb_aycicek_usd_ton", "ptb_aycicek_tl_ton", "ptb_aycicek_usd_ton", "edtb_aycicek_tl_ton", "edtb_aycicek_usd_ton"];
    const esc = v => {
      const s = v == null ? "" : String(v);
      return /[",\n;]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const lines = [header.join(";")].concat(points.map(p => cols.map(c => esc(p[c])).join(";")));
    const blob = new Blob(["﻿" + lines.join("\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "ticaret-borsasi-ozet-aycicek-" + new Date().toISOString().slice(0, 10) + ".csv";
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function renderTable(points, rowLimit, page) {
    const tbody = document.getElementById("exchange-summary-aycicek-tbody");
    tbody.textContent = "";
    const sorted = [...points].sort((a, b) => b.date.localeCompare(a.date));
    const info = paginateRows(sorted, page, rowLimit);
    exchangePage = info.page;
    info.slice.forEach(p => {
      const tr = document.createElement("tr");
      tr.style.cursor = "pointer";
      tr.title = tt("selectedDayPrefix") + fmtDateFull(p.date);
      tr.addEventListener("click", () => selectDay(p.date));
      const cells = [
        fmtDateFull(p.date),
        fmtUsdTry(p.usd),
        fmtPriceTon(p.uztbTl), fmtUsdTon(p.uztbUsd),
        fmtPriceTon(p.ctbTl), fmtUsdTon(p.ctbUsd),
        fmtPriceTon(p.ptbTl), fmtUsdTon(p.ptbUsd),
        fmtPriceTon(p.edtbTl), fmtUsdTon(p.edtbUsd),
      ];
      cells.forEach((text, i) => {
        const td = document.createElement("td");
        if (i > 0) td.className = "num-col";
        td.textContent = text;
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    });
    updatePagerUI("exchange-summary-aycicek", info);
  }

  let merged = [];
  let currency = "try";
  let rowLimit = 10;
  let exchangePage = 0;
  let dateStart = null;
  let dateEnd = null;
  let selectedDate = null;

  function filteredMerged() {
    return merged.filter(p => {
      if (dateStart && p.date < dateStart) return false;
      if (dateEnd && p.date > dateEnd) return false;
      return true;
    });
  }

  function renderAll() {
    exchangePage = 0;
    const rows = filteredMerged();
    // seçili gün artık görünür aralığın dışında kalıyorsa sıfırla
    if (selectedDate && !rows.some(p => p.date === selectedDate)) { selectedDate = null; updateSelectedDayBanner(); }
    renderKpis(rows, currency);
    renderLegend();
    drawChart(rows, currency);
    renderTable(rows, rowLimit, exchangePage);
  }

  function buildDateControls() {
    const startInput = document.getElementById("exchange-summary-aycicek-date-start");
    const endInput = document.getElementById("exchange-summary-aycicek-date-end");
    if (!merged.length) { renderAll(); return; }
    const allDates = merged.map(p => p.date).sort();
    const minDate = allDates[0], maxDate = allDates[allDates.length - 1];
    startInput.min = minDate; startInput.max = maxDate;
    endInput.min = minDate; endInput.max = maxDate;
    startInput.value = minDate; endInput.value = maxDate;

    function setActivePreset(btn) {
      document.querySelectorAll("#exchange-summary-aycicek-period-presets .seg").forEach(b => b.classList.toggle("active", b === btn));
    }

    function applyPreset(preset) {
      if (preset === "all") {
        dateStart = null; dateEnd = null;
        startInput.value = minDate; endInput.value = maxDate;
      } else {
        const end = new Date(maxDate + "T00:00:00");
        const start = new Date(end);
        start.setDate(start.getDate() - Number(preset) + 1);
        const startIso = start.toISOString().slice(0, 10);
        dateStart = startIso < minDate ? minDate : startIso;
        dateEnd = maxDate;
        startInput.value = dateStart; endInput.value = dateEnd;
      }
      renderAll();
    }

    document.querySelectorAll("#exchange-summary-aycicek-period-presets .seg").forEach(btn => {
      btn.addEventListener("click", () => { setActivePreset(btn); applyPreset(btn.dataset.preset); });
    });
    startInput.addEventListener("change", () => {
      dateStart = startInput.value || null;
      setActivePreset(null);
      renderAll();
    });
    endInput.addEventListener("change", () => {
      dateEnd = endInput.value || null;
      setActivePreset(null);
      renderAll();
    });

    // Varsayılan "Son 90 Gün" — diğer tüm borsa panelleriyle tutarlı tek standart.
    setActivePreset(document.querySelector('#exchange-summary-aycicek-period-presets .seg[data-preset="90"]'));
    applyPreset("90");
  }

  document.getElementById("exchange-aycicek-currency-toggle").querySelectorAll(".seg").forEach(btn => {
    btn.addEventListener("click", () => {
      currency = btn.dataset.currency;
      document.getElementById("exchange-aycicek-currency-toggle").querySelectorAll(".seg").forEach(b => b.classList.toggle("active", b === btn));
      const rows = filteredMerged();
      renderKpis(rows, currency);
      drawChart(rows, currency);
    });
  });
  document.getElementById("exchange-summary-aycicek-row-limit").querySelectorAll(".seg").forEach(btn => {
    btn.addEventListener("click", () => {
      rowLimit = Number(btn.dataset.limit);
      exchangePage = 0;
      document.getElementById("exchange-summary-aycicek-row-limit").querySelectorAll(".seg").forEach(b => b.classList.toggle("active", b === btn));
      renderTable(filteredMerged(), rowLimit, exchangePage);
    });
  });
  document.getElementById("exchange-summary-aycicek-page-prev").addEventListener("click", () => {
    exchangePage -= 1;
    renderTable(filteredMerged(), rowLimit, exchangePage);
  });
  document.getElementById("exchange-summary-aycicek-page-next").addEventListener("click", () => {
    exchangePage += 1;
    renderTable(filteredMerged(), rowLimit, exchangePage);
  });
  document.getElementById("exchange-summary-aycicek-export-btn").addEventListener("click", () => {
    const rows = filteredMerged();
    if (!rows.length) return;
    exportCsv(rows);
  });
  document.getElementById("exchange-summary-aycicek-selected-day-clear").addEventListener("click", () => {
    selectedDate = null;
    updateSelectedDayBanner();
    renderKpis(filteredMerged(), currency);
  });

  function updateAsofBadge() {
    const badge = document.getElementById("exchange-summary-aycicek-asof-badge");
    badge.textContent = merged.length ? tt("asofPrefix") + fmtDateFull(merged[merged.length - 1].date) : tt("asofNoData");
  }

  function applyLanguage(newLang) {
    lang = newLang;
    document.getElementById("exchange-summary-aycicek-chart-title").textContent = tt("chartTitle");
    document.getElementById("exchange-summary-aycicek-table-title").textContent = tt("tableTitle");
    document.getElementById("exchange-summary-aycicek-label-daterange").textContent = tt("labelDateRange");
    document.getElementById("exchange-summary-aycicek-label-quickselect").textContent = tt("labelQuickSelect");
    document.querySelector('#exchange-summary-aycicek-period-presets .seg[data-preset="30"]').textContent = tt("preset30");
    document.querySelector('#exchange-summary-aycicek-period-presets .seg[data-preset="90"]').textContent = tt("preset90");
    document.querySelector('#exchange-summary-aycicek-period-presets .seg[data-preset="all"]').textContent = tt("presetAll");
    document.getElementById("exchange-summary-aycicek-th-date").textContent = tt("thDate");
    document.getElementById("exchange-summary-aycicek-th-usd").textContent = tt("thUsd");
    document.getElementById("exchange-summary-aycicek-th-uztb-tl").textContent = tt("thUztbTl");
    document.getElementById("exchange-summary-aycicek-th-uztb-usd").textContent = tt("thUztbUsd");
    document.getElementById("exchange-summary-aycicek-th-ctb-tl").textContent = tt("thCtbTl");
    document.getElementById("exchange-summary-aycicek-th-ctb-usd").textContent = tt("thCtbUsd");
    document.getElementById("exchange-summary-aycicek-th-ptb-tl").textContent = tt("thPtbTl");
    document.getElementById("exchange-summary-aycicek-th-ptb-usd").textContent = tt("thPtbUsd");
    document.getElementById("exchange-summary-aycicek-th-edtb-tl").textContent = tt("thEdtbTl");
    document.getElementById("exchange-summary-aycicek-th-edtb-usd").textContent = tt("thEdtbUsd");
    document.getElementById("exchange-summary-aycicek-export-btn").textContent = tt("exportBtn");
    document.getElementById("exchange-summary-aycicek-page-prev").title = tt("prevPageTitle");
    document.getElementById("exchange-summary-aycicek-page-next").title = tt("nextPageTitle");
    document.getElementById("exchange-summary-aycicek-label-selectedday").textContent = tt("selectedDayLabel");
    document.getElementById("exchange-summary-aycicek-selected-day-clear").textContent = tt("backToToday");
    updateAsofBadge();
    updateSelectedDayBanner();
    renderAll();
  }
  window.__registerI18nPanel(applyLanguage);

  let loaded = false;
  window.__aycicekSummaryTab = {
    onActivate() {
      if (loaded) return;
      loaded = true;
      Promise.all([fetchUztbAycicek(), fetchCtbAycicek(), fetchPtbAycicek(), fetchEdtbAycicek(), fetchTcmbRates()])
        .then(([uztbRows, ctbRows, ptbRows, edtbRows, tcmbRows]) => {
          window.__updateStatusFromCache(["summary-aycicek-uztb", "summary-aycicek-ctb", "summary-aycicek-ptb", "summary-aycicek-edtb", "summary-tcmb"]);
          lang = window.__appLang || "tr";
          merged = buildMerged(dailyMap(uztbRows), dailyMap(ctbRows), dailyMap(ptbRows), dailyMap(edtbRows), tcmbDailyMap(tcmbRows));
          updateAsofBadge();
          buildDateControls();
        })
        .catch(err => {
          console.error(err);
          loaded = false; // sekmeye tekrar gelinince yeniden denensin
          document.getElementById("exchange-summary-aycicek-asof-badge").textContent = tt("asofError");
        });
    },
  };
})();

// ---------------------------------------------------------------------------
// TÜRİB (Türkiye Ürün İhtisas Borsası) alt sekmesi — Ticaret Borsası
// sekmesinin içinde ikinci bir kaynak: TÜİK/WASDE/ESR'den tamamen ayrı,
// günlük bülten kazınarak elde edilen GERÇEK elektronik ürün senedi (ELÜS)
// işlemleri (sadece Normal Seans). Varsayılan ürün filtresi "MISIR 1.SINIF".
(function () {
  "use strict";

  const cfg = window.TUIK_DASHBOARD_CONFIG;
  const LINE_COLOR = "var(--series-export)";
  const CHART_W = 960, CHART_H = 240, PADL = 70, PADR = 20, PADT = 16, PADB = 28;
  const DEFAULT_PRODUCT = "MISIR 1.SINIF";

  // ---------- i18n (TR/EN/RU) — site geneli window.__registerI18nPanel'e
  // kayıtlı. "Türkiye Ürün İhtisas Borsası" kurumun resmi adı/özel isim
  // olduğundan hiçbir dilde değiştirilmiyor; LİDAŞ (lisanslı depo işletmesi)
  // şirket adları da gerçek kurum adı olduğundan Türkçe kalıyor. Grup/Tip/
  // Sınıf ürün etiketleri (MISIR, BUĞDAY, 1.SINIF gibi) kapalı/sabit bir
  // küme olduğundan KTB'nin ürün grubu çevirisiyle aynı mantıkla çevriliyor
  // — state içindeki ham Türkçe değerler değişmiyor, sadece görünüm.
  const TURIB_LOCALES = { tr: "tr-TR", en: "en-US", ru: "ru-RU" };
  const TURIB_STRINGS = {
    tr: {
      bannerStrong: "TÜRİB (Türkiye Ürün İhtisas Borsası) günlük bülteni",
      bannerBody: " — Normal Seans elektronik ürün senedi (ELÜS) işlemleri, her iş günü 18:00'da o günün bülteni çekilir. Ağırlıklı ortalama fiyat, aynı gün içindeki tüm işlemlerin miktar-ağırlıklı ortalamasıdır.",
      labelGrup: "Ürün Grubu", labelAltTip: "Tip", labelSinif: "Sınıf", labelLidas: "LİDAŞ",
      lidasPlaceholder: "Tümü — LİDAŞ aramak için yazın…", tableSearchPlaceholder: "Tabloda LİDAŞ/il/ilçe ara…",
      labelDateRange: "Tarih Aralığı", labelQuickSelect: "Hızlı seçim",
      preset30: "Son 30 Gün", preset90: "Son 90 Gün", presetAll: "Tüm Zamanlar",
      chartTitlePrefix: "Fiyat eğilimi (TL/ton)", tonnageChartTitle: "Günlük işlem hacmi (ton)",
      tableTitle: "Günlük işlemler",
      exportBtn: "Excel'e aktar (CSV)", prevPageTitle: "Önceki sayfa", nextPageTitle: "Sonraki sayfa",
      legendAvg: "Ağırlıklı Ortalama", legendMax: "En Yüksek", legendMin: "En Düşük",
      tooltipAvg: "Ağırlıklı Ort.", tooltipMax: "En Yüksek", tooltipMin: "En Düşük",
      noDataChart: "Bu filtrede veri yok.",
      kpiAvgPrice: "Ağırlıklı ortalama fiyat (seçili dönem)", kpiLastPrice: "Son fiyat",
      kpiTotalVolume: "Toplam işlem hacmi", kpiTotalValue: "Toplam işlem değeri",
      thDate: "Tarih", thClass: "Sınıf", thLidas: "LİDAŞ Adı", thIl: "İl", thIlce: "İlçe",
      thAvg: "Ağ. Ort. Fiyat", thQty: "İşlem Miktarı", thValue: "İşlem Hacmi", thCount: "İşlem Adedi",
      noResults: "Sonuç yok",
      asofPrefix: "Son veri: ", asofNoData: "Veri yok", asofError: "Veri çekilemedi",
      tonSuffix: " ton", priceSuffix: " TL/ton",
    },
    en: {
      bannerStrong: "TÜRİB (Türkiye Ürün İhtisas Borsası) daily bulletin",
      bannerBody: " — Normal Session electronic product note (ELÜS) trades; the day's bulletin is fetched every business day at 18:00 (TR time). The weighted average price is the quantity-weighted average of all that day's trades.",
      labelGrup: "Product Group", labelAltTip: "Type", labelSinif: "Class", labelLidas: "LİDAŞ",
      lidasPlaceholder: "All — type to search LİDAŞ…", tableSearchPlaceholder: "Search LİDAŞ/province/district in table…",
      labelDateRange: "Date Range", labelQuickSelect: "Quick select",
      preset30: "Last 30 Days", preset90: "Last 90 Days", presetAll: "All Time",
      chartTitlePrefix: "Price trend (TRY/ton)", tonnageChartTitle: "Daily trade volume (ton)",
      tableTitle: "Daily trades",
      exportBtn: "Export to Excel (CSV)", prevPageTitle: "Previous page", nextPageTitle: "Next page",
      legendAvg: "Weighted Average", legendMax: "Highest", legendMin: "Lowest",
      tooltipAvg: "Weighted Avg.", tooltipMax: "Highest", tooltipMin: "Lowest",
      noDataChart: "No data for this filter.",
      kpiAvgPrice: "Weighted average price (selected period)", kpiLastPrice: "Last price",
      kpiTotalVolume: "Total trade volume", kpiTotalValue: "Total trade value",
      thDate: "Date", thClass: "Class", thLidas: "LİDAŞ Name", thIl: "Province", thIlce: "District",
      thAvg: "Weighted Avg. Price", thQty: "Quantity", thValue: "Trade Value", thCount: "Trade Count",
      noResults: "No results",
      asofPrefix: "Latest data: ", asofNoData: "No data", asofError: "Failed to fetch data",
      tonSuffix: " ton", priceSuffix: " TRY/ton",
    },
    ru: {
      bannerStrong: "TÜRİB (Türkiye Ürün İhtisas Borsası) — суточный бюллетень",
      bannerBody: " — сделки с электронными товарными расписками (ELÜS) основной сессии; бюллетень за день загружается каждый рабочий день в 18:00 (время Турции). Средневзвешенная цена — это средняя по объёму цена всех сделок дня.",
      labelGrup: "Товарная группа", labelAltTip: "Тип", labelSinif: "Класс", labelLidas: "LİDAŞ",
      lidasPlaceholder: "Все — введите для поиска LİDAŞ…", tableSearchPlaceholder: "Поиск LİDAŞ/области/района в таблице…",
      labelDateRange: "Период", labelQuickSelect: "Быстрый выбор",
      preset30: "Последние 30 дней", preset90: "Последние 90 дней", presetAll: "Всё время",
      chartTitlePrefix: "Динамика цены (TRY/т)", tonnageChartTitle: "Суточный объём торгов (т)",
      tableTitle: "Суточные сделки",
      exportBtn: "Экспорт в Excel (CSV)", prevPageTitle: "Предыдущая страница", nextPageTitle: "Следующая страница",
      legendAvg: "Средневзвешенная", legendMax: "Максимум", legendMin: "Минимум",
      tooltipAvg: "Средневзв.", tooltipMax: "Максимум", tooltipMin: "Минимум",
      noDataChart: "Нет данных для этого фильтра.",
      kpiAvgPrice: "Средневзвешенная цена (за период)", kpiLastPrice: "Последняя цена",
      kpiTotalVolume: "Общий объём торгов", kpiTotalValue: "Общая стоимость торгов",
      thDate: "Дата", thClass: "Класс", thLidas: "Название LİDAŞ", thIl: "Область", thIlce: "Район",
      thAvg: "Сред. взв. цена", thQty: "Объём", thValue: "Стоимость", thCount: "Число сделок",
      noResults: "Нет результатов",
      asofPrefix: "Данные на: ", asofNoData: "Нет данных", asofError: "Не удалось загрузить данные",
      tonSuffix: " т", priceSuffix: " TRY/т",
    },
  };
  // Grup/Tip/Sınıf: kapalı küme — KTB'nin ürün grubu çevirisiyle aynı yaklaşım.
  const GRUP_NAMES_I18N = {
    "ARPA": { en: "Barley", ru: "Ячмень" },
    "BUĞDAY": { en: "Wheat", ru: "Пшеница" },
    "ÇAVDAR": { en: "Rye", ru: "Рожь" },
    "MISIR": { en: "Corn", ru: "Кукуруза" },
    "SOYA FASULYESİ": { en: "Soybeans", ru: "Соевые бобы" },
    "YULAF BEYAZ": { en: "White Oats", ru: "Белый овёс" },
  };
  const ALTTIP_NAMES_I18N = {
    "EKMEKLİK BEYAZ": { en: "Bread Wheat, White", ru: "Хлебная, белая" },
    "EKMEKLİK KIRMIZI": { en: "Bread Wheat, Red", ru: "Хлебная, красная" },
    "MAKARNALIK": { en: "Durum (Pasta)", ru: "Твёрдая (макаронная)" },
  };
  const SINIF_NAMES_I18N = {
    "1.SINIF": { en: "Class 1", ru: "1 класс" },
    "2.SINIF": { en: "Class 2", ru: "2 класс" },
    "3.SINIF": { en: "Class 3", ru: "3 класс" },
    "DÜŞÜK VASIFLI": { en: "Low Quality", ru: "Низкое качество" },
  };
  let lang = "tr";
  function tt(key) { return TURIB_STRINGS[lang][key]; }
  function translateGrup(g) { if (lang === "tr" || !g) return g; return (GRUP_NAMES_I18N[g] && GRUP_NAMES_I18N[g][lang]) || g; }
  function translateAltTip(a) { if (lang === "tr" || !a) return a; return (ALTTIP_NAMES_I18N[a] && ALTTIP_NAMES_I18N[a][lang]) || a; }
  function translateSinif(s) { if (lang === "tr" || !s) return s; return (SINIF_NAMES_I18N[s] && SINIF_NAMES_I18N[s][lang]) || s; }
  // full: "MISIR 1.SINIF" / "BUĞDAY EKMEKLİK BEYAZ 1.SINIF" gibi ham değer —
  // parseProductName ile parçalanıp her parça çevrilip yeniden birleştirilir.
  function translateProductFull(full) {
    if (lang === "tr" || !full) return full;
    const p = parseProductName(full);
    const parts = [translateGrup(p.grup)];
    if (p.altTip) parts.push(translateAltTip(p.altTip));
    if (p.sinif) parts.push(translateSinif(p.sinif));
    return parts.join(" ");
  }

  function fmtKg(v) {
    if (v == null || isNaN(v)) return "—";
    const a = Math.abs(v);
    if (a >= 1e6) return (v / 1e6).toFixed(2) + "M kg";
    if (a >= 1e3) return (v / 1e3).toFixed(1) + "K kg";
    return (Math.round(v) || 0) + " kg";
  }
  function fmtTon(v) {
    if (v == null || isNaN(v)) return "—";
    return (v / 1000).toLocaleString(TURIB_LOCALES[lang], { maximumFractionDigits: 1 }) + tt("tonSuffix");
  }
  function fmtTl(v) {
    if (v == null || isNaN(v)) return "—";
    const a = Math.abs(v);
    if (a >= 1e6) return (v / 1e6).toFixed(2) + "M TL";
    if (a >= 1e3) return (v / 1e3).toFixed(1) + "K TL";
    return (Math.round(v) || 0) + " TL";
  }
  // v: TL/ton olarak ZATEN ölçeklenmiş değer bekler (dailyWeightedSeries/
  // overallWeightedAvg dönüşü) — ham DB değeri (TL/kg) veriliyorsa çağıran
  // taraf ×1000 yapmalı (bkz. tablo satırları).
  function fmtPriceTon(v) {
    if (v == null || isNaN(v)) return "—";
    return v.toLocaleString(TURIB_LOCALES[lang], { minimumFractionDigits: 0, maximumFractionDigits: 0 }) + tt("priceSuffix");
  }
  function fmtDateShort(iso) {
    return new Date(iso + "T00:00:00").toLocaleDateString(TURIB_LOCALES[lang], { day: "2-digit", month: "short" });
  }
  function fmtDateFull(iso) {
    return new Date(iso + "T00:00:00").toLocaleDateString(TURIB_LOCALES[lang], { day: "numeric", month: "long", year: "numeric" });
  }

  const CACHE_TTL_MS = 3 * 60 * 60 * 1000; // 3 saat — veri günde bir (18:00) güncelleniyor

  async function fetchTuribRows() {
    const cached = window.__supaCache.get("turib", CACHE_TTL_MS);
    if (cached) return cached;

    const headers = { apikey: cfg.SUPABASE_ANON_KEY, Authorization: `Bearer ${cfg.SUPABASE_ANON_KEY}` };
    const rows = await fetchAllPagesParallel(
      `${cfg.SUPABASE_URL}/rest/v1/turib_bulletin?select=trade_date,isin_kodu,enstruman_sinifi,agirlikli_ortalama_fiyat,en_dusuk,en_yuksek,islem_adedi,islem_miktari_kg,islem_hacmi_tl,lidas_adi,il,ilce&order=trade_date.asc`,
      headers
    );
    window.__supaCache.set("turib", rows);
    return rows;
  }

  // ---------- tooltip (diğer panellerle aynı görünüm) ----------
  function makeTooltip() {
    let el = document.querySelector(".tooltip");
    if (!el) { el = document.createElement("div"); el.className = "tooltip"; document.body.appendChild(el); }
    return el;
  }
  function showTooltip(evt, node) {
    const tip = makeTooltip();
    tip.textContent = ""; tip.appendChild(node);
    tip.style.opacity = "1";
    let x = evt.clientX + 14, y = evt.clientY + 14;
    tip.style.left = x + "px"; tip.style.top = y + "px";
    const rect = tip.getBoundingClientRect();
    if (rect.right > window.innerWidth) tip.style.left = (evt.clientX - rect.width - 14) + "px";
    if (rect.bottom > window.innerHeight) tip.style.top = (evt.clientY - rect.height - 14) + "px";
  }
  function hideTooltip() { const t = document.querySelector(".tooltip"); if (t) t.style.opacity = "0"; }

  // Grafikte birden çok ürün seçildiğinde her birini ayrı renkle göstermek
  // için ürün çiplerindeki aynı renk paleti (bkz. TÜİK paneli CAT_COLORS) —
  // TÜİK'in kendi IIFE'si içinde tanımlı olduğundan buraya ayrıca tanımlıyoruz.
  const CAT_COLORS = [
    "var(--series-export)", "var(--series-import)", "var(--cat-3)", "var(--cat-4)", "var(--cat-5)",
    "var(--cat-6)", "var(--cat-7)", "var(--cat-8)", "var(--cat-9)", "var(--cat-10)", "var(--cat-11)",
  ];

  let allRows = [];
  // state.products: seçili enstruman_sinifi değerlerinin kümesi — her zaman
  // o anki Grup+Tip kapsamının alt kümesi (bkz. buildProductControls).
  const state = { products: new Set(), grup: null, altTip: null, lidas: null, dateStart: null, dateEnd: null, tableSearch: "" };

  function filteredRows(rows) {
    return rows.filter(r => {
      if (state.lidas && r.lidas_adi !== state.lidas) return false;
      if (state.dateStart && r.trade_date < state.dateStart) return false;
      if (state.dateEnd && r.trade_date > state.dateEnd) return false;
      return true;
    });
  }
  function productRows() {
    return allRows.filter(r => state.products.has(r.enstruman_sinifi));
  }
  function currentRows() {
    return filteredRows(productRows());
  }
  function rowsForProduct(product) {
    return filteredRows(allRows.filter(r => r.enstruman_sinifi === product));
  }
  // Seçili ürünleri Sınıf sırasına göre (1.SINIF, 2.SINIF, ...) sabit bir
  // sırayla döndürür — grafik/legend/KPI/çip renkleri hep bu sırayla eşleşsin.
  function selectedSorted() {
    return [...state.products].sort((a, b) => SINIF_ORDER.indexOf(parseProductName(a).sinif) - SINIF_ORDER.indexOf(parseProductName(b).sinif));
  }
  // Tek ürün seçiliyken eski (tek renkli) görünümü korumak için, çoklu
  // seçimde her ürüne kendi rengini, tekli seçimde her zaman LINE_COLOR'ı verir.
  function colorForProduct(product) {
    const selected = selectedSorted();
    if (selected.length <= 1) return LINE_COLOR;
    const idx = selected.indexOf(product);
    return idx >= 0 ? CAT_COLORS[idx % CAT_COLORS.length] : LINE_COLOR;
  }

  // tarihe göre hacim-ağırlıklı ortalama fiyat: her satırın kendi
  // ağırlıklı ortalama fiyatını, o satırın işlem miktarıyla tartarak
  // birleştiriyoruz (tek bir ISIN'in günlük fiyatı zaten kendi içinde
  // ağırlıklı — burada sadece aynı güne ait birden çok ISIN/LİDAŞ'ı
  // doğru şekilde tek bir günlük fiyata indiriyoruz). En düşük/en yüksek
  // o günün tüm satırlarındaki en_dusuk/en_yuksek'in min/max'ı. Fiyatlar
  // TL/ton'a çevrilerek (×1000) döndürülüyor — DB TL/kg tutuyor.
  function dailyWeightedSeries(rows) {
    const byDate = new Map();
    rows.forEach(r => {
      if (r.agirlikli_ortalama_fiyat == null || r.islem_miktari_kg == null) return;
      const e = byDate.get(r.trade_date) || { sumPriceKg: 0, sumKg: 0, minPrice: null, maxPrice: null };
      e.sumPriceKg += r.agirlikli_ortalama_fiyat * r.islem_miktari_kg;
      e.sumKg += r.islem_miktari_kg;
      if (r.en_dusuk != null && r.en_dusuk > 0) e.minPrice = e.minPrice == null ? r.en_dusuk : Math.min(e.minPrice, r.en_dusuk);
      if (r.en_yuksek != null && r.en_yuksek > 0) e.maxPrice = e.maxPrice == null ? r.en_yuksek : Math.max(e.maxPrice, r.en_yuksek);
      byDate.set(r.trade_date, e);
    });
    return [...byDate.entries()]
      .map(([date, e]) => ({
        date,
        price: e.sumKg > 0 ? (e.sumPriceKg / e.sumKg) * 1000 : null,
        minPrice: e.minPrice != null ? e.minPrice * 1000 : null,
        maxPrice: e.maxPrice != null ? e.maxPrice * 1000 : null,
        kg: e.sumKg,
        ton: e.sumKg / 1000,
      }))
      .filter(p => p.price != null)
      .sort((a, b) => a.date.localeCompare(b.date));
  }

  function overallWeightedAvg(rows) {
    let sumPriceKg = 0, sumKg = 0;
    rows.forEach(r => {
      if (r.agirlikli_ortalama_fiyat == null || r.islem_miktari_kg == null) return;
      sumPriceKg += r.agirlikli_ortalama_fiyat * r.islem_miktari_kg;
      sumKg += r.islem_miktari_kg;
    });
    return sumKg > 0 ? (sumPriceKg / sumKg) * 1000 : null;
  }

  // perProduct.length > 1 ise her ürün için kendi renginde bir legend
  // satırı gösterir (çip/grafik renkleriyle birebir aynı); tek ürün
  // seçiliyken eski Ağırlıklı Ortalama/En Yüksek/En Düşük legend'ı kalır.
  function renderPriceLegend(perProduct) {
    const el = document.getElementById("turib-price-legend");
    el.textContent = "";
    if (perProduct.length > 1) {
      perProduct.forEach(s => {
        const key = document.createElement("span");
        key.className = "key";
        const sw = document.createElement("span");
        sw.className = "swatch-line";
        sw.style.background = s.color; sw.style.borderColor = s.color;
        key.appendChild(sw);
        key.appendChild(document.createTextNode(translateProductFull(s.product)));
        el.appendChild(key);
      });
      return;
    }
    [
      [tt("legendAvg"), false],
      [tt("legendMax"), true],
      [tt("legendMin"), true],
    ].forEach(([label, dashed]) => {
      const key = document.createElement("span");
      key.className = "key";
      const sw = document.createElement("span");
      sw.className = "swatch-line" + (dashed ? " dashed" : "");
      sw.style.background = dashed ? "none" : LINE_COLOR;
      sw.style.borderColor = LINE_COLOR;
      key.appendChild(sw);
      key.appendChild(document.createTextNode(label));
      el.appendChild(key);
    });
  }

  // sıçramalı (null) günlerde çizgiyi koparan, birden çok alt-yol içerebilen
  // path verisi üretir — min/max her gün dolu olmayabilir.
  function buildGappedPath(points, field, xScale, yScale) {
    let d = "";
    let drawing = false;
    points.forEach((p, i) => {
      const v = p[field];
      if (v == null) { drawing = false; return; }
      d += (drawing ? "L" : "M") + xScale(i) + "," + yScale(v) + " ";
      drawing = true;
    });
    return d.trim();
  }

  // perProduct: [{ product, color, points }] — her ürünün kendi
  // dailyWeightedSeries çıktısı. Tek ürün seçiliyken eski görünüm (alan
  // dolgusu + kesikli en yüksek/en düşük + kalın ortalama çizgisi) birebir
  // korunur; birden çok ürün seçiliyken her biri kendi renginde düz bir
  // çizgi olarak çizilir (karışıklığı önlemek için alan/kesikli çizgi yok).
  function drawPriceChart(perProduct) {
    const svg = document.getElementById("turib-chart");
    svg.textContent = "";
    svg.setAttribute("viewBox", "0 0 " + CHART_W + " " + CHART_H);

    const allDates = [...new Set(perProduct.flatMap(s => s.points.map(p => p.date)))].sort();
    if (!allDates.length) {
      const t = document.createElementNS("http://www.w3.org/2000/svg", "text");
      t.setAttribute("x", PADL); t.setAttribute("y", CHART_H / 2); t.setAttribute("class", "axis-label");
      t.textContent = tt("noDataChart");
      svg.appendChild(t);
      return;
    }

    const multi = perProduct.length > 1;
    const xStep = allDates.length > 1 ? (CHART_W - PADL - PADR) / (allDates.length - 1) : 0;
    const xScale = i => allDates.length > 1 ? PADL + i * xStep : (PADL + (CHART_W - PADR)) / 2;

    // her serinin noktalarını paylaşılan tarih eksenine hizala — bir ürünün
    // işlem olmayan günlerinde null bırakılır (çizgi o günde kopar).
    const aligned = perProduct.map(s => {
      const byDate = new Map(s.points.map(p => [p.date, p]));
      return { product: s.product, color: s.color, points: allDates.map(d => byDate.get(d) || { date: d, price: null, minPrice: null, maxPrice: null }) };
    });

    const allVals = aligned.flatMap(s => s.points.flatMap(p => multi ? [p.price] : [p.price, p.minPrice, p.maxPrice])).filter(v => v != null);
    const minVal = Math.min(...allVals), maxVal = Math.max(...allVals);
    const span = maxVal - minVal || Math.abs(maxVal) || 1;
    const yPad = span * 0.1;
    const yScale = v => CHART_H - PADB - ((v - minVal + yPad) / (span + 2 * yPad)) * (CHART_H - PADB - PADT);

    for (let g = 0; g <= 3; g++) {
      const y = PADT + (g * (CHART_H - PADB - PADT)) / 3;
      const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
      line.setAttribute("class", "gridline");
      line.setAttribute("x1", PADL); line.setAttribute("x2", CHART_W - PADR);
      line.setAttribute("y1", y); line.setAttribute("y2", y);
      svg.appendChild(line);
      const t = document.createElementNS("http://www.w3.org/2000/svg", "text");
      t.setAttribute("x", PADL - 8); t.setAttribute("y", y + 3);
      t.setAttribute("text-anchor", "end"); t.setAttribute("class", "axis-label");
      t.textContent = Math.round(maxVal + yPad - (g * (span + 2 * yPad)) / 3).toLocaleString("tr-TR");
      svg.appendChild(t);
    }

    const minLabelGap = 56;
    const tickEvery = Math.max(1, Math.ceil(minLabelGap / Math.max(xStep, 1)));
    allDates.forEach((date, i) => {
      const isLast = i === allDates.length - 1;
      if (i % tickEvery !== 0 && !isLast) return;
      if (isLast && allDates.length > 1 && (allDates.length - 1) % tickEvery !== 0) {
        const prevShown = Math.floor((allDates.length - 1) / tickEvery) * tickEvery;
        if ((allDates.length - 1 - prevShown) * xStep < minLabelGap) return;
      }
      const t = document.createElementNS("http://www.w3.org/2000/svg", "text");
      t.setAttribute("x", xScale(i)); t.setAttribute("y", CHART_H - 5);
      t.setAttribute("text-anchor", "middle"); t.setAttribute("class", "axis-label");
      t.textContent = fmtDateShort(date);
      svg.appendChild(t);
    });

    const hoverLine = document.createElementNS("http://www.w3.org/2000/svg", "line");
    hoverLine.setAttribute("class", "baseline");
    hoverLine.setAttribute("y1", PADT); hoverLine.setAttribute("y2", CHART_H - PADB);
    hoverLine.style.opacity = "0";
    svg.appendChild(hoverLine);

    if (!multi) {
      const points = aligned[0].points;
      const color = LINE_COLOR;
      const avgPts = points.map((p, i) => [xScale(i), yScale(p.price)]);
      if (avgPts.length === 1) {
        const dot = document.createElementNS("http://www.w3.org/2000/svg", "circle");
        dot.setAttribute("cx", avgPts[0][0]); dot.setAttribute("cy", avgPts[0][1]); dot.setAttribute("r", "4");
        dot.setAttribute("fill", color);
        svg.appendChild(dot);
      } else {
        const gradId = "turibAreaGradient";
        const defs = document.createElementNS("http://www.w3.org/2000/svg", "defs");
        const grad = document.createElementNS("http://www.w3.org/2000/svg", "linearGradient");
        grad.setAttribute("id", gradId);
        grad.setAttribute("x1", "0"); grad.setAttribute("y1", "0"); grad.setAttribute("x2", "0"); grad.setAttribute("y2", "1");
        const stop1 = document.createElementNS("http://www.w3.org/2000/svg", "stop");
        stop1.setAttribute("offset", "0%"); stop1.setAttribute("stop-color", color); stop1.setAttribute("stop-opacity", "0.18");
        const stop2 = document.createElementNS("http://www.w3.org/2000/svg", "stop");
        stop2.setAttribute("offset", "100%"); stop2.setAttribute("stop-color", color); stop2.setAttribute("stop-opacity", "0");
        grad.appendChild(stop1); grad.appendChild(stop2);
        defs.appendChild(grad);
        svg.appendChild(defs);

        const baseline = CHART_H - PADB;
        const areaD = "M" + avgPts[0][0] + "," + baseline + " " + avgPts.map(p => "L" + p[0] + "," + p[1]).join(" ") + " L" + avgPts[avgPts.length - 1][0] + "," + baseline + " Z";
        const area = document.createElementNS("http://www.w3.org/2000/svg", "path");
        area.setAttribute("d", areaD);
        area.setAttribute("fill", "url(#" + gradId + ")");
        area.setAttribute("stroke", "none");
        svg.appendChild(area);

        // kesikli en yüksek / en düşük çizgileri — ortalamanın altında kalsın
        ["maxPrice", "minPrice"].forEach(field => {
          const d = buildGappedPath(points, field, xScale, yScale);
          if (!d) return;
          const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
          path.setAttribute("d", d);
          path.setAttribute("stroke", color); path.setAttribute("stroke-width", "1.5");
          path.setAttribute("stroke-dasharray", "5 4"); path.setAttribute("opacity", "0.6");
          path.setAttribute("fill", "none"); path.setAttribute("stroke-linecap", "round");
          svg.appendChild(path);
        });

        // kalın ağırlıklı ortalama çizgisi — en üstte, en belirgin
        const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
        path.setAttribute("d", avgPts.map((p, i) => (i === 0 ? "M" : "L") + p[0] + "," + p[1]).join(" "));
        path.setAttribute("stroke", color); path.setAttribute("stroke-width", "3");
        path.setAttribute("fill", "none"); path.setAttribute("stroke-linejoin", "round"); path.setAttribute("stroke-linecap", "round");
        svg.appendChild(path);

        const lastPt = avgPts[avgPts.length - 1];
        const endDot = document.createElementNS("http://www.w3.org/2000/svg", "circle");
        endDot.setAttribute("cx", lastPt[0]); endDot.setAttribute("cy", lastPt[1]); endDot.setAttribute("r", "4.5");
        endDot.setAttribute("fill", "var(--surface-1)"); endDot.setAttribute("stroke", color); endDot.setAttribute("stroke-width", "2.5");
        svg.appendChild(endDot);
      }
    } else {
      aligned.forEach(s => {
        let d = ""; let drawing = false;
        s.points.forEach((p, i) => {
          if (p.price == null) { drawing = false; return; }
          d += (drawing ? "L" : "M") + xScale(i) + "," + yScale(p.price) + " ";
          drawing = true;
        });
        if (d.trim()) {
          const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
          path.setAttribute("d", d.trim());
          path.setAttribute("stroke", s.color); path.setAttribute("stroke-width", "2.5");
          path.setAttribute("fill", "none"); path.setAttribute("stroke-linejoin", "round"); path.setAttribute("stroke-linecap", "round");
          svg.appendChild(path);
        }
        for (let i = s.points.length - 1; i >= 0; i--) {
          if (s.points[i].price != null) {
            const endDot = document.createElementNS("http://www.w3.org/2000/svg", "circle");
            endDot.setAttribute("cx", xScale(i)); endDot.setAttribute("cy", yScale(s.points[i].price)); endDot.setAttribute("r", "4");
            endDot.setAttribute("fill", "var(--surface-1)"); endDot.setAttribute("stroke", s.color); endDot.setAttribute("stroke-width", "2.5");
            svg.appendChild(endDot);
            break;
          }
        }
      });
    }

    const hitLayer = document.createElementNS("http://www.w3.org/2000/svg", "g");
    allDates.forEach((date, i) => {
      const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
      const hitW = Math.max(xStep, 6);
      rect.setAttribute("x", xScale(i) - hitW / 2); rect.setAttribute("y", PADT);
      rect.setAttribute("width", hitW); rect.setAttribute("height", CHART_H - PADB - PADT);
      rect.setAttribute("fill", "transparent"); rect.style.cursor = "pointer";
      rect.tabIndex = 0;
      const showFn = evt => {
        hoverLine.setAttribute("x1", xScale(i)); hoverLine.setAttribute("x2", xScale(i));
        hoverLine.style.opacity = "1";
        const wrap = document.createElement("div");
        const ttl = document.createElement("div"); ttl.className = "ttl"; ttl.textContent = fmtDateFull(date);
        wrap.appendChild(ttl);
        if (!multi) {
          const p = aligned[0].points[i];
          [[tt("tooltipAvg"), p.price], [tt("tooltipMax"), p.maxPrice], [tt("tooltipMin"), p.minPrice]].forEach(([label, val]) => {
            const row = document.createElement("div"); row.className = "row";
            const l = document.createElement("span"); l.textContent = label + ": ";
            const v = document.createElement("span"); v.className = "val"; v.textContent = fmtPriceTon(val);
            row.appendChild(l); row.appendChild(v);
            wrap.appendChild(row);
          });
        } else {
          aligned.forEach(s => {
            const p = s.points[i];
            if (p.price == null) return;
            const row = document.createElement("div"); row.className = "row";
            const l = document.createElement("span");
            const dot = document.createElement("span"); dot.textContent = "● "; dot.style.color = s.color;
            l.appendChild(dot);
            l.appendChild(document.createTextNode(translateProductFull(s.product) + ": "));
            const v = document.createElement("span"); v.className = "val"; v.textContent = fmtPriceTon(p.price);
            row.appendChild(l); row.appendChild(v);
            wrap.appendChild(row);
          });
        }
        showTooltip(evt, wrap);
      };
      rect.addEventListener("pointermove", showFn);
      rect.addEventListener("focus", showFn);
      rect.addEventListener("pointerleave", () => { hoverLine.style.opacity = "0"; hideTooltip(); });
      rect.addEventListener("blur", () => { hoverLine.style.opacity = "0"; hideTooltip(); });
      hitLayer.appendChild(rect);
    });
    svg.appendChild(hitLayer);
  }

  const TON_CHART_H = 110, TON_PADT = 10, TON_PADB = 24;

  function drawTonnageChart(points) {
    const svg = document.getElementById("turib-tonnage-chart");
    svg.textContent = "";
    svg.setAttribute("viewBox", "0 0 " + CHART_W + " " + TON_CHART_H);
    if (!points.length) {
      const t = document.createElementNS("http://www.w3.org/2000/svg", "text");
      t.setAttribute("x", PADL); t.setAttribute("y", TON_CHART_H / 2); t.setAttribute("class", "axis-label");
      t.textContent = tt("noDataChart");
      svg.appendChild(t);
      return;
    }
    const xStep = points.length > 1 ? (CHART_W - PADL - PADR) / (points.length - 1) : 0;
    const xScale = i => points.length > 1 ? PADL + i * xStep : (PADL + (CHART_W - PADR)) / 2;
    const maxTon = Math.max(...points.map(p => p.ton), 1);
    const yScale = v => TON_CHART_H - TON_PADB - (v / maxTon) * (TON_CHART_H - TON_PADB - TON_PADT);

    [0, maxTon].forEach(val => {
      const y = yScale(val);
      const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
      line.setAttribute("class", "gridline");
      line.setAttribute("x1", PADL); line.setAttribute("x2", CHART_W - PADR);
      line.setAttribute("y1", y); line.setAttribute("y2", y);
      svg.appendChild(line);
      const t = document.createElementNS("http://www.w3.org/2000/svg", "text");
      t.setAttribute("x", PADL - 8); t.setAttribute("y", y + 3);
      t.setAttribute("text-anchor", "end"); t.setAttribute("class", "axis-label");
      t.textContent = val.toLocaleString("tr-TR", { maximumFractionDigits: 1 }) + " ton";
      svg.appendChild(t);
    });

    const minLabelGap = 56;
    const tickEvery = Math.max(1, Math.ceil(minLabelGap / Math.max(xStep, 1)));
    points.forEach((p, i) => {
      const isLast = i === points.length - 1;
      if (i % tickEvery !== 0 && !isLast) return;
      if (isLast && points.length > 1 && (points.length - 1) % tickEvery !== 0) {
        const prevShown = Math.floor((points.length - 1) / tickEvery) * tickEvery;
        if ((points.length - 1 - prevShown) * xStep < minLabelGap) return;
      }
      const t = document.createElementNS("http://www.w3.org/2000/svg", "text");
      t.setAttribute("x", xScale(i)); t.setAttribute("y", TON_CHART_H - 5);
      t.setAttribute("text-anchor", "middle"); t.setAttribute("class", "axis-label");
      t.textContent = fmtDateShort(p.date);
      svg.appendChild(t);
    });

    const barW = Math.max(2, Math.min(xStep * 0.6, 14));
    const hitLayer = document.createElementNS("http://www.w3.org/2000/svg", "g");
    points.forEach((p, i) => {
      const x = xScale(i);
      const y = yScale(p.ton);
      const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
      rect.setAttribute("x", x - barW / 2); rect.setAttribute("y", y);
      rect.setAttribute("width", barW); rect.setAttribute("height", Math.max(0, (TON_CHART_H - TON_PADB) - y));
      rect.setAttribute("fill", LINE_COLOR); rect.setAttribute("opacity", "0.55"); rect.setAttribute("rx", "1.5");
      svg.appendChild(rect);

      const hit = document.createElementNS("http://www.w3.org/2000/svg", "rect");
      const hitW = Math.max(xStep, 6);
      hit.setAttribute("x", x - hitW / 2); hit.setAttribute("y", TON_PADT);
      hit.setAttribute("width", hitW); hit.setAttribute("height", TON_CHART_H - TON_PADB - TON_PADT);
      hit.setAttribute("fill", "transparent"); hit.style.cursor = "pointer";
      hit.tabIndex = 0;
      const showFn = evt => {
        const wrap = document.createElement("div");
        const ttl = document.createElement("div"); ttl.className = "ttl"; ttl.textContent = fmtDateFull(p.date);
        wrap.appendChild(ttl);
        const row = document.createElement("div"); row.className = "row";
        const v = document.createElement("span"); v.className = "val";
        v.textContent = p.ton.toLocaleString("tr-TR", { maximumFractionDigits: 1 }) + " ton";
        row.appendChild(v);
        wrap.appendChild(row);
        showTooltip(evt, wrap);
      };
      hit.addEventListener("pointermove", showFn);
      hit.addEventListener("focus", showFn);
      hit.addEventListener("pointerleave", hideTooltip);
      hit.addEventListener("blur", hideTooltip);
      hitLayer.appendChild(hit);
    });
    svg.appendChild(hitLayer);
  }

  // rows: o anki filtrelerle TÜM seçili ürünlerin birleşik satırları (toplam
  // hacim/değer için); perProduct: her seçili ürünün kendi fiyat serisi —
  // birden çok ürün seçiliyken her biri kendi rengiyle etiketli ayrı kutu.
  function renderKpis(rows, perProduct) {
    const el = document.getElementById("turib-kpi-row");
    el.textContent = "";
    const multi = perProduct.length > 1;
    const tiles = [];
    perProduct.forEach(s => {
      const prodRows = rowsForProduct(s.product);
      const prefix = multi ? translateProductFull(s.product) + " — " : "";
      tiles.push({ color: multi ? s.color : null, label: prefix + tt("kpiAvgPrice"), value: fmtPriceTon(overallWeightedAvg(prodRows)) });
      tiles.push({ color: multi ? s.color : null, label: prefix + tt("kpiLastPrice"), value: s.points.length ? fmtPriceTon(s.points[s.points.length - 1].price) : "—" });
    });
    tiles.push({ color: null, label: tt("kpiTotalVolume"), value: fmtTon(rows.reduce((s, r) => s + (r.islem_miktari_kg || 0), 0)) });
    tiles.push({ color: null, label: tt("kpiTotalValue"), value: fmtTl(rows.reduce((s, r) => s + (r.islem_hacmi_tl || 0), 0)) });
    tiles.forEach(t => {
      const tile = document.createElement("div");
      tile.className = "stat-tile";
      const l = document.createElement("div"); l.className = "label";
      if (t.color) {
        const dot = document.createElement("span"); dot.textContent = "● "; dot.style.color = t.color;
        l.appendChild(dot);
      }
      l.appendChild(document.createTextNode(t.label));
      const v = document.createElement("div"); v.className = "value num"; v.textContent = t.value;
      tile.appendChild(l); tile.appendChild(v);
      el.appendChild(tile);
    });
  }

  let rowLimit = 10;
  let tablePage = 0;

  function renderTable(rows) {
    const thead = document.getElementById("turib-thead");
    const tbody = document.getElementById("turib-tbody");
    const foot = document.getElementById("turib-table-foot");
    thead.textContent = ""; tbody.textContent = ""; foot.textContent = "";
    const multi = state.products.size > 1;
    const cols = multi
      ? [tt("thDate"), tt("thClass"), tt("thLidas"), tt("thIl"), tt("thIlce"), tt("thAvg"), tt("thQty"), tt("thValue"), tt("thCount")]
      : [tt("thDate"), tt("thLidas"), tt("thIl"), tt("thIlce"), tt("thAvg"), tt("thQty"), tt("thValue"), tt("thCount")];
    cols.forEach(c => { const th = document.createElement("th"); th.textContent = c; thead.appendChild(th); });

    const q = state.tableSearch.toLocaleLowerCase("tr");
    const filtered = q
      ? rows.filter(r => [r.lidas_adi, r.il, r.ilce].some(v => v && v.toLocaleLowerCase("tr").includes(q)))
      : rows;
    const sorted = [...filtered].sort((a, b) => b.trade_date.localeCompare(a.trade_date) || (a.lidas_adi || "").localeCompare(b.lidas_adi || "", "tr"));
    document.getElementById("turib-table-title").textContent = tt("tableTitle");
    const info = paginateRows(sorted, tablePage, rowLimit);
    tablePage = info.page;
    info.slice.forEach(r => {
      const tr = document.createElement("tr");
      const cells = [fmtDateFull(r.trade_date)];
      if (multi) cells.push(translateSinif(parseProductName(r.enstruman_sinifi).sinif));
      cells.push(
        r.lidas_adi || "—", r.il || "—", r.ilce || "—",
        fmtPriceTon(r.agirlikli_ortalama_fiyat != null ? r.agirlikli_ortalama_fiyat * 1000 : null), fmtKg(r.islem_miktari_kg), fmtTl(r.islem_hacmi_tl), String(r.islem_adedi ?? "—"),
      );
      cells.forEach(c => { const td = document.createElement("td"); td.textContent = c; tr.appendChild(td); });
      tbody.appendChild(tr);
    });
    updatePagerUI("turib", info);
  }

  function exportTuribCsv(rows) {
    const cols = ["trade_date", "isin_kodu", "enstruman_sinifi", "agirlikli_ortalama_fiyat", "islem_adedi", "islem_miktari_kg", "islem_hacmi_tl", "lidas_adi", "il", "ilce"];
    const esc = v => {
      const s = v == null ? "" : String(v);
      return /[",\n;]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const lines = [cols.join(";")].concat(rows.map(r => cols.map(c => esc(r[c])).join(";")));
    const blob = new Blob(["﻿" + lines.join("\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "turib-bulten-" + new Date().toISOString().slice(0, 10) + ".csv";
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function renderAll() {
    tablePage = 0; // filtre değişince sayfa 1'e dönülür — eski sayfa artık anlamsız
    const rows = currentRows();
    const combinedSeries = dailyWeightedSeries(rows); // tonaj grafiği için — toplam hacim, fiyat karışmaz
    const selected = selectedSorted();
    const perProduct = selected.map(product => ({
      product,
      color: colorForProduct(product),
      points: dailyWeightedSeries(rowsForProduct(product)),
    }));
    document.getElementById("turib-chart-title").textContent = tt("chartTitlePrefix") + " — " + selected.map(translateProductFull).join(" + ") + (state.lidas ? " · " + state.lidas : "");
    renderPriceLegend(perProduct);
    drawPriceChart(perProduct);
    drawTonnageChart(combinedSeries);
    renderKpis(rows, perProduct);
    renderTable(rows);
  }

  function buildDateControls() {
    const startInput = document.getElementById("turib-date-start");
    const endInput = document.getElementById("turib-date-end");
    if (!allRows.length) return;
    const allDates = allRows.map(r => r.trade_date).sort();
    const minDate = allDates[0], maxDate = allDates[allDates.length - 1];
    startInput.min = minDate; startInput.max = maxDate;
    endInput.min = minDate; endInput.max = maxDate;
    startInput.value = minDate; endInput.value = maxDate;

    function setActivePreset(btn) {
      document.querySelectorAll("#turib-period-presets .seg").forEach(b => b.classList.toggle("active", b === btn));
    }

    function applyPreset(preset) {
      if (preset === "all") {
        state.dateStart = null; state.dateEnd = null;
        startInput.value = minDate; endInput.value = maxDate;
      } else {
        const end = new Date(maxDate + "T00:00:00");
        const start = new Date(end);
        start.setDate(start.getDate() - Number(preset) + 1);
        const startIso = start.toISOString().slice(0, 10);
        state.dateStart = startIso < minDate ? minDate : startIso;
        state.dateEnd = maxDate;
        startInput.value = state.dateStart; endInput.value = state.dateEnd;
      }
      renderAll();
    }

    document.querySelectorAll("#turib-period-presets .seg").forEach(btn => {
      btn.addEventListener("click", () => { setActivePreset(btn); applyPreset(btn.dataset.preset); });
    });
    startInput.addEventListener("change", () => {
      state.dateStart = startInput.value || null;
      setActivePreset(null);
      renderAll();
    });
    endInput.addEventListener("change", () => {
      state.dateEnd = endInput.value || null;
      setActivePreset(null);
      renderAll();
    });

    // Varsayılan "Son 90 Gün" — bkz. exchange-summary'deki aynı değişikliğin notu.
    setActivePreset(document.querySelector('#turib-period-presets .seg[data-preset="90"]'));
    applyPreset("90");
  }

  // TÜRİB ürün adları "[GRUP] [opsiyonel TİP] [SINIF]" biçiminde — örn.
  // "BUĞDAY EKMEKLİK BEYAZ 1.SINIF" ya da düz "MISIR 1.SINIF". 20 ürünü tek
  // satırda listelemek yerine kademeli seçim yapıyoruz: önce Grup, Buğday
  // gibi alt tipi olan bir grupsa Tip, sonra Sınıf — ekran kalabalaşmasın.
  const SINIF_ORDER = ["1.SINIF", "2.SINIF", "3.SINIF", "DÜŞÜK VASIFLI"];

  function parseProductName(name) {
    const m = name.match(/^(.*?)\s+(\d+\.SINIF|DÜŞÜK VASIFLI)$/);
    if (!m) return { full: name, grup: name, altTip: null, sinif: "" };
    const prefix = m[1], sinif = m[2];
    if (prefix.startsWith("BUĞDAY ")) {
      return { full: name, grup: "BUĞDAY", altTip: prefix.slice(7), sinif };
    }
    return { full: name, grup: prefix, altTip: null, sinif };
  }

  function renderChipRow(wrapId, options, activeValue, onPick, displayFn) {
    const wrap = document.getElementById(wrapId);
    wrap.textContent = "";
    options.forEach(opt => {
      const btn = document.createElement("button");
      btn.className = "chip" + (opt === activeValue ? " active" : "");
      btn.type = "button"; btn.textContent = displayFn ? displayFn(opt) : opt;
      btn.addEventListener("click", () => onPick(opt));
      wrap.appendChild(btn);
    });
  }

  // Sınıf satırı TEK seçim değil — kullanıcı aynı Grup+Tip kapsamında
  // (örn. Mısır) birden fazla sınıfı (1.SINIF + 2.SINIF) aynı anda
  // seçebilsin diye her çip bir toggle'dır. Seçili olan çipler, grafikte
  // kullanılacak renkle aynı küçük kare işaretini taşır (hangisinin seçili
  // olduğu ve hangi rengi temsil ettiği tek bakışta görünür); tek ürün
  // seçiliyken (varsayılan durum) renk karesi gösterilmez, eski sade görünüm
  // korunur.
  function renderSinifChipRow(wrapId, entries, onToggle) {
    const wrap = document.getElementById(wrapId);
    wrap.textContent = "";
    const multi = state.products.size > 1;
    entries.forEach(entry => {
      const active = state.products.has(entry.full);
      const btn = document.createElement("button");
      btn.className = "chip" + (active ? " active" : "");
      btn.type = "button";
      btn.setAttribute("aria-pressed", String(active));
      if (active && multi) {
        const sw = document.createElement("span");
        sw.className = "swatch";
        sw.style.background = colorForProduct(entry.full);
        btn.appendChild(sw);
      }
      btn.appendChild(document.createTextNode(translateSinif(entry.sinif)));
      btn.addEventListener("click", () => onToggle(entry));
      wrap.appendChild(btn);
    });
  }

  function buildProductControls() {
    const allProducts = [...new Set(allRows.map(r => r.enstruman_sinifi))];
    const parsed = allProducts.map(parseProductName);

    function pickDefaultForCandidates(candidates) {
      const def = candidates.find(p => p.sinif === "1.SINIF") || candidates[0];
      return def ? new Set([def.full]) : new Set();
    }

    // artık mevcut olmayan ürünleri seçili kümeden temizle
    for (const p of [...state.products]) {
      if (!allProducts.includes(p)) state.products.delete(p);
    }

    // ilk yükleme ya da kapsam (grup) artık geçersiz/boşsa varsayılana dön
    if (!state.grup || !parsed.some(p => p.grup === state.grup) || !state.products.size) {
      const def = parsed.find(p => p.full === DEFAULT_PRODUCT) || parsed[0];
      if (def) {
        state.grup = def.grup; state.altTip = def.altTip;
        state.products = new Set([def.full]);
      }
    }

    // 1. kademe: Grup — grup/tip değiştirmek yeni bir bağlama geçmek demektir,
    // seçim bu yeni bağlamın varsayılanına döner (eski gruptaki seçim anlamsız kalır)
    const grups = [...new Set(parsed.map(p => p.grup))].sort((a, b) => a.localeCompare(b, "tr"));
    renderChipRow("turib-grup", grups, state.grup, (grup) => {
      state.grup = grup;
      const candidates = parsed.filter(p => p.grup === grup);
      const altTips = [...new Set(candidates.map(p => p.altTip).filter(Boolean))].sort((a, b) => a.localeCompare(b, "tr"));
      state.altTip = altTips.length ? altTips[0] : null;
      const scoped = candidates.filter(p => p.altTip === state.altTip);
      state.products = pickDefaultForCandidates(scoped);
      buildProductControls();
      renderAll();
    }, translateGrup);

    // 2. kademe: Tip (yalnızca seçili grubun alt tipi varsa gösterilir — Buğday)
    const altTipGroup = document.getElementById("turib-alttip-group");
    const grupCandidates = parsed.filter(p => p.grup === state.grup);
    const altTips = [...new Set(grupCandidates.map(p => p.altTip).filter(Boolean))].sort((a, b) => a.localeCompare(b, "tr"));
    if (altTips.length) {
      altTipGroup.hidden = false;
      renderChipRow("turib-alttip", altTips, state.altTip, (altTip) => {
        state.altTip = altTip;
        const scoped = grupCandidates.filter(p => p.altTip === altTip);
        state.products = pickDefaultForCandidates(scoped);
        buildProductControls();
        renderAll();
      }, translateAltTip);
    } else {
      altTipGroup.hidden = true;
      document.getElementById("turib-alttip").textContent = "";
    }

    // 3. kademe: Sınıf — çoklu seçim (toggle), bkz. renderSinifChipRow
    const sinifCandidates = grupCandidates.filter(p => p.altTip === state.altTip)
      .sort((a, b) => SINIF_ORDER.indexOf(a.sinif) - SINIF_ORDER.indexOf(b.sinif));
    renderSinifChipRow("turib-sinif", sinifCandidates, (entry) => {
      if (state.products.has(entry.full)) {
        if (state.products.size > 1) state.products.delete(entry.full); // en az 1 ürün seçili kalmalı
      } else {
        state.products.add(entry.full);
      }
      buildProductControls();
      renderAll();
    });
  }

  function renderLidasSelected() {
    const wrap = document.getElementById("turib-lidas-selected");
    wrap.textContent = "";
    if (!state.lidas) return;
    const chip = document.createElement("button");
    chip.className = "chip active";
    chip.type = "button";
    chip.appendChild(document.createTextNode(state.lidas));
    const x = document.createElement("span");
    x.className = "x"; x.textContent = " ✕";
    chip.appendChild(x);
    chip.addEventListener("click", () => { state.lidas = null; renderLidasSelected(); renderAll(); });
    wrap.appendChild(chip);
  }

  function buildLidasSearch() {
    const input = document.getElementById("turib-lidas-search");
    const box = document.getElementById("turib-lidas-suggestions");
    function closeBox() { box.classList.remove("open"); box.textContent = ""; }
    function renderSuggestions() {
      const q = input.value.trim().toLocaleLowerCase("tr");
      const allNames = [...new Set(productRows().map(r => r.lidas_adi))].filter(Boolean).sort((a, b) => a.localeCompare(b, "tr"));
      const names = q ? allNames.filter(n => n.toLocaleLowerCase("tr").includes(q)) : allNames;
      box.textContent = "";
      if (!names.length) {
        const empty = document.createElement("div"); empty.className = "empty"; empty.textContent = tt("noResults");
        box.appendChild(empty);
      } else {
        names.forEach(name => {
          const btn = document.createElement("button");
          btn.type = "button"; btn.textContent = name;
          btn.addEventListener("mousedown", evt => {
            evt.preventDefault();
            input.value = "";
            closeBox();
            state.lidas = name;
            renderLidasSelected();
            renderAll();
          });
          box.appendChild(btn);
        });
      }
      box.classList.add("open");
    }
    input.addEventListener("input", renderSuggestions);
    input.addEventListener("focus", renderSuggestions);
    input.addEventListener("click", renderSuggestions);
    input.addEventListener("blur", () => setTimeout(closeBox, 120));
  }

  function updateAsofBadge() {
    const badge = document.getElementById("turib-asof-badge");
    badge.textContent = allRows.length
      ? tt("asofPrefix") + fmtDateFull(allRows.reduce((max, r) => (r.trade_date > max ? r.trade_date : max), allRows[0].trade_date))
      : tt("asofNoData");
  }

  // Dil değişince sabit metinler (banner/etiketler/placeholder/preset/
  // başlıklar/buton/pager) yeniden yazılır; veri varsa ürün çipleri (Grup/
  // Tip/Sınıf çevirisi) + grafik/legend/KPI/tablo da tt()/translateXxx ile
  // yeniden render edilir. "Türkiye Ürün İhtisas Borsası" ve LİDAŞ şirket
  // adları özel isim olduğundan hiçbir dilde değiştirilmiyor.
  function applyLanguage(newLang) {
    lang = newLang;
    document.getElementById("turib-banner-strong").textContent = tt("bannerStrong");
    document.getElementById("turib-banner-body").textContent = tt("bannerBody");
    document.getElementById("turib-label-grup").textContent = tt("labelGrup");
    document.getElementById("turib-label-alttip").textContent = tt("labelAltTip");
    document.getElementById("turib-label-sinif").textContent = tt("labelSinif");
    document.getElementById("turib-label-lidas").textContent = tt("labelLidas");
    document.getElementById("turib-lidas-search").placeholder = tt("lidasPlaceholder");
    document.getElementById("turib-table-search").placeholder = tt("tableSearchPlaceholder");
    document.getElementById("turib-label-daterange").textContent = tt("labelDateRange");
    document.getElementById("turib-label-quickselect").textContent = tt("labelQuickSelect");
    document.querySelector('#turib-period-presets .seg[data-preset="30"]').textContent = tt("preset30");
    document.querySelector('#turib-period-presets .seg[data-preset="90"]').textContent = tt("preset90");
    document.querySelector('#turib-period-presets .seg[data-preset="all"]').textContent = tt("presetAll");
    document.getElementById("turib-tonnage-title").textContent = tt("tonnageChartTitle");
    document.getElementById("turib-export-btn").textContent = tt("exportBtn");
    document.getElementById("turib-page-prev").title = tt("prevPageTitle");
    document.getElementById("turib-page-next").title = tt("nextPageTitle");
    updateAsofBadge();
    if (allRows.length) {
      buildProductControls();
      renderAll();
    }
  }
  window.__registerI18nPanel(applyLanguage);

  let loaded = false;
  window.__turibTab = {
    onActivate() {
      if (loaded) return;
      loaded = true;
      fetchTuribRows()
        .then(rows => {
          window.__updateStatusFromCache("turib");
          lang = window.__appLang || "tr";
          allRows = rows;
          updateAsofBadge();
          buildProductControls();
          buildDateControls();
          renderAll();
        })
        .catch(err => {
          console.error(err);
          loaded = false; // sekmeye tekrar gelinince yeniden denensin
          document.getElementById("turib-asof-badge").textContent = tt("asofError");
        });
    },
  };

  buildLidasSearch();

  document.getElementById("turib-table-search").addEventListener("input", (e) => {
    state.tableSearch = e.target.value.trim();
    tablePage = 0;
    renderTable(currentRows());
  });

  document.getElementById("turib-row-limit").querySelectorAll(".seg").forEach(btn => {
    btn.addEventListener("click", () => {
      rowLimit = Number(btn.dataset.limit);
      tablePage = 0;
      document.getElementById("turib-row-limit").querySelectorAll(".seg").forEach(b => b.classList.toggle("active", b === btn));
      renderTable(currentRows());
    });
  });
  document.getElementById("turib-page-prev").addEventListener("click", () => {
    tablePage -= 1;
    renderTable(currentRows());
  });
  document.getElementById("turib-page-next").addEventListener("click", () => {
    tablePage += 1;
    renderTable(currentRows());
  });

  document.getElementById("turib-export-btn").addEventListener("click", () => {
    const rows = currentRows();
    if (!rows.length) return;
    exportTuribCsv(rows);
  });
})();

// ---------------------------------------------------------------------------
// Tek-emtialı, günlük özet yayınlayan ticaret borsaları (UZTB ve benzeri
// küçük borsalar) için ortak panel fabrikası — kaynakta geçmiş veri için
// tarih parametreli bir API yok, bu yüzden DB zaten GÜNLÜK ÖZET satırları
// tutuyor (bir gün = bir satır: min/maks/ağırlıklı ortalama fiyat, toplam
// kilo, ortalama yağ oranı), satırlar doğrudan grafik noktasına dönüşüyor.
// Her borsa kendi element id öneki + Supabase tablosu + banner metniyle
// initDailySummaryBorsaPanel(cfg) çağrısıyla kaydoluyor (bkz. dosya sonu).
const DAILY_BORSA_COMMON_STRINGS = {
  tr: {
    dateRangeLabel: "Tarih Aralığı", quickSelectLabel: "Hızlı seçim",
    preset30: "Son 30 Gün", preset90: "Son 90 Gün", presetAll: "Tüm Zamanlar",
    chartTitle: "Fiyat eğilimi (TL/ton)", tonnageChartTitle: "Günlük işlem hacmi (ton)",
    tableTitle: "Günlük özet",
    exportBtn: "Excel'e aktar (CSV)", prevPageTitle: "Önceki sayfa", nextPageTitle: "Sonraki sayfa",
    legendAvg: "Ağırlıklı Ortalama", legendMax: "En Yüksek", legendMin: "En Düşük",
    tooltipAvg: "Ağırlıklı Ort.", tooltipMax: "En Yüksek", tooltipMin: "En Düşük",
    noDataChart: "Bu filtrede veri yok.",
    kpiAvgPrice: "Ağırlıklı ortalama fiyat (seçili dönem)", kpiLastPrice: "Son fiyat",
    kpiTotalVolume: "Toplam işlem hacmi", kpiAvgYag: "Ortalama yağ oranı (seçili dönem)", kpiYagCost: "Ortalama yağ maliyeti (ton yağ başına)",
    thDate: "Tarih", thMin: "En Düşük", thMax: "En Yüksek", thAvg: "Ağ. Ort. Fiyat", thQty: "Toplam Miktar", thCount: "İşlem Adedi", thYag: "Ort. Yağ", thYagCost: "Ton Yağ Maliyeti", thProduct: "Ürün",
    asofPrefix: "Son veri: ", asofNoData: "Veri yok", asofError: "Veri çekilemedi",
    tonSuffix: " ton", priceSuffix: " TL/ton",
    legendAvgPlain: "Ortalama", kpiAvgPricePlain: "Ortalama fiyat (seçili dönem)",
    tooltipAvgPlain: "Ort.", thAvgPlain: "Ort. Fiyat",
    productGroupLabel: "Ürün Grubu", productPickerLabel: "Çeşit",
  },
  en: {
    dateRangeLabel: "Date Range", quickSelectLabel: "Quick select",
    preset30: "Last 30 Days", preset90: "Last 90 Days", presetAll: "All Time",
    chartTitle: "Price trend (TRY/ton)", tonnageChartTitle: "Daily trade volume (ton)",
    tableTitle: "Daily summary",
    exportBtn: "Export to Excel (CSV)", prevPageTitle: "Previous page", nextPageTitle: "Next page",
    legendAvg: "Weighted Average", legendMax: "Highest", legendMin: "Lowest",
    tooltipAvg: "Weighted Avg.", tooltipMax: "Highest", tooltipMin: "Lowest",
    noDataChart: "No data for this filter.",
    kpiAvgPrice: "Weighted average price (selected period)", kpiLastPrice: "Last price",
    kpiTotalVolume: "Total trade volume", kpiAvgYag: "Average oil content (selected period)", kpiYagCost: "Average oil cost (per ton of oil)",
    thDate: "Date", thMin: "Lowest", thMax: "Highest", thAvg: "Weighted Avg. Price", thQty: "Total Quantity", thCount: "Trade Count", thYag: "Avg. Oil", thYagCost: "Cost per Ton of Oil", thProduct: "Product",
    asofPrefix: "Latest data: ", asofNoData: "No data", asofError: "Failed to fetch data",
    tonSuffix: " ton", priceSuffix: " TRY/ton",
    legendAvgPlain: "Average", kpiAvgPricePlain: "Average price (selected period)",
    tooltipAvgPlain: "Avg.", thAvgPlain: "Avg. Price",
    productGroupLabel: "Product Group", productPickerLabel: "Variant",
  },
  ru: {
    dateRangeLabel: "Период", quickSelectLabel: "Быстрый выбор",
    preset30: "Последние 30 дней", preset90: "Последние 90 дней", presetAll: "Всё время",
    chartTitle: "Динамика цены (TRY/т)", tonnageChartTitle: "Суточный объём торгов (т)",
    tableTitle: "Суточная сводка",
    exportBtn: "Экспорт в Excel (CSV)", prevPageTitle: "Предыдущая страница", nextPageTitle: "Следующая страница",
    legendAvg: "Средневзвешенная", legendMax: "Максимум", legendMin: "Минимум",
    tooltipAvg: "Средневзв.", tooltipMax: "Максимум", tooltipMin: "Минимум",
    noDataChart: "Нет данных для этого фильтра.",
    kpiAvgPrice: "Средневзвешенная цена (за период)", kpiLastPrice: "Последняя цена",
    kpiTotalVolume: "Общий объём торгов", kpiAvgYag: "Средняя масличность (за период)", kpiYagCost: "Средняя стоимость масла (за тонну масла)",
    thDate: "Дата", thMin: "Минимум", thMax: "Максимум", thAvg: "Сред. взв. цена", thQty: "Общий объём", thCount: "Число сделок", thYag: "Сред. масличность", thYagCost: "Цена тонны масла", thProduct: "Продукт",
    asofPrefix: "Данные на: ", asofNoData: "Нет данных", asofError: "Не удалось загрузить данные",
    tonSuffix: " т", priceSuffix: " TRY/т",
    legendAvgPlain: "Среднее", kpiAvgPricePlain: "Средняя цена (за период)",
    tooltipAvgPlain: "Сред.", thAvgPlain: "Сред. цена",
    productGroupLabel: "Товарная группа", productPickerLabel: "Вид",
  },
};

// GTB/ÇTB/PTB gibi günde çok ürünlü kaynaklarda TÜRİB'deki gibi gruplanmış
// çoklu seçim sunuyoruz: ürün adı aşağıdaki temel emtia anahtar
// kelimelerinden birini içeriyorsa o grup altında toplanıyor (örn.
// "EKMEKLİK BUĞDAY", "MAKARNALIK BUĞDAY", "SERT BUĞDAY (...)" hepsi
// "BUĞDAY" grubuna), eşleşme yoksa ürünün kendi adı tek başına bir grup olur.
const BASE_COMMODITY_KEYWORDS = ["BUĞDAY", "ARPA", "MISIR", "AYÇİÇE", "YULAF", "NOHUT", "MERCİMEK", "FİĞ", "TRİTİKALE", "ÇAVDAR", "KANOLA"];
function baseCommodityGroup(name) {
  for (const kw of BASE_COMMODITY_KEYWORDS) {
    if (name.includes(kw)) return kw === "AYÇİÇE" ? "AYÇİÇEĞİ" : kw;
  }
  return name;
}
// Çoklu ürün seçiliyken her birine kendi rengini vermek için TÜRİB panelinin
// kullandığı aynı palet (bkz. o IIFE'deki CAT_COLORS) — ayrı tanımlanıyor
// çünkü bu fabrika ayrı bir kapsamda.
const DAILY_BORSA_CAT_COLORS = [
  "var(--series-export)", "var(--series-import)", "var(--cat-3)", "var(--cat-4)", "var(--cat-5)",
  "var(--cat-6)", "var(--cat-7)", "var(--cat-8)", "var(--cat-9)", "var(--cat-10)", "var(--cat-11)",
];

// cfg: { id, table, lineColorVar, bannerStrong: {tr,en,ru}, bannerBody: {tr,en,ru} }
// "id" her DOM id'sinin öneki ve Supabase cache anahtarı; kurumun resmi adı
// (bannerStrong içinde) özel isim sayılıp hiçbir dilde değiştirilmiyor —
// sadece açıklama cümlesi (bannerBody) çevriliyor (bkz. KTB/TÜRİB/UZTB'deki
// aynı kural).
function initDailySummaryBorsaPanel(cfg) {
  const id = cfg.id;
  const appCfg = window.TUIK_DASHBOARD_CONFIG;
  const LINE_COLOR = cfg.lineColorVar;
  // Her kaynağın veri şekli farklı (GTB: miktar/işlem yok; ÇTB/PTB/UZTB:
  // miktar+işlem var; sadece UZTB'de yağ oranı var) — bu bayraklar hangi
  // KPI/tonaj grafiği/tablo kolonunun gösterileceğini ayrı ayrı kontrol ediyor. Fiyatların zaten TL/TON
  // cinsinden gelmesi (GTB — UZTB/KTB/TÜRİB/ÇTB/PTB'nin TL/kg'sinden farklı)
  // ve günde çok ürünlü kaynaklarda ürün seçici gösterilmesi ayrı bayraklar.
  const hasQty = cfg.hasQty !== false;
  const hasCount = cfg.hasCount !== false;
  const hasYag = !!cfg.hasYag;
  const rawIsTlPerTon = !!cfg.rawIsTlPerTon;
  const hasProductPicker = !!cfg.hasProductPicker;
  const CHART_W = 960, CHART_H = 240, PADL = 70, PADR = 20, PADT = 16, PADB = 28;
  const TON_CHART_H = 110, TON_PADT = 10, TON_PADB = 24;
  let rowLimit = 10;
  let tablePage = 0;

  function scalePrice(v) {
    if (v == null) return null;
    return rawIsTlPerTon ? v : v * 1000;
  }
  // Ton yağ maliyeti: tohumun fiyatı ÷ içerdiği yağ oranı.
  function yagCost(r) {
    return r.ort_yag ? scalePrice(r.ort_fiyat / (r.ort_yag / 100)) : null;
  }
  // "Ağırlıklı Ortalama" ifadesi miktar verisi olmayan kaynaklarda yanlış
  // (ağırlıklanacak bir miktar yok) — hasQty false ise bu dört anahtar için
  // "Plain" (ağırlıksız) varyant kullanılıyor.
  function ttA(key) { return !hasQty ? STRINGS[lang][key + "Plain"] : STRINGS[lang][key]; }

  const LOCALES = { tr: "tr-TR", en: "en-US", ru: "ru-RU" };
  const STRINGS = {};
  for (const l of ["tr", "en", "ru"]) {
    STRINGS[l] = Object.assign({}, DAILY_BORSA_COMMON_STRINGS[l], { bannerStrong: cfg.bannerStrong[l], bannerBody: cfg.bannerBody[l] });
  }
  let lang = "tr";
  function tt(key) { return STRINGS[lang][key]; }

  function fmtPriceTon(v) {
    if (v == null || isNaN(v)) return "—";
    return v.toLocaleString(LOCALES[lang], { minimumFractionDigits: 0, maximumFractionDigits: 0 }) + tt("priceSuffix");
  }
  function fmtTon(v) {
    if (v == null || isNaN(v)) return "—";
    return v.toLocaleString(LOCALES[lang], { maximumFractionDigits: 1 }) + tt("tonSuffix");
  }
  function fmtPct(v) {
    if (v == null || isNaN(v)) return "—";
    return "%" + v.toLocaleString(LOCALES[lang], { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  function fmtDateShort(iso) {
    return new Date(iso + "T00:00:00").toLocaleDateString(LOCALES[lang], { day: "2-digit", month: "short" });
  }
  function fmtDateFull(iso) {
    return new Date(iso + "T00:00:00").toLocaleDateString(LOCALES[lang], { day: "numeric", month: "long", year: "numeric" });
  }

  const CACHE_TTL_MS = 3 * 60 * 60 * 1000;

  async function fetchRows() {
    const cached = window.__supaCache.get(id, CACHE_TTL_MS);
    if (cached) return cached;
    const headers = { apikey: appCfg.SUPABASE_ANON_KEY, Authorization: `Bearer ${appCfg.SUPABASE_ANON_KEY}` };
    const selectCols = ["trade_date", "urun_adi", "min_fiyat", "max_fiyat", "ort_fiyat"]
      .concat(hasQty ? ["toplam_kilo"] : [])
      .concat(hasCount ? ["islem_adet"] : [])
      .concat(hasYag ? ["ort_yag"] : [])
      .concat(cfg.extraCols || [])
      .join(",");
    // id.asc: aynı güne ait çok satır sayfa sınırına denk gelince Range
    // sayfalaması satır kaçırmasın/tekrarlamasın diye belirleyici sıralama.
    // cfg.extraQuery: kaynağa özel ek PostgREST filtresi (örn. ETB'de sadece
    // KG birimli ürünler — TL/ton dönüşümü LT birimli süt için anlamsız).
    const rows = await fetchAllPagesParallel(
      `${appCfg.SUPABASE_URL}/rest/v1/${cfg.table}?select=${selectCols}${cfg.extraQuery || ""}&order=trade_date.asc,id.asc`,
      headers
    );
    window.__supaCache.set(id, rows);
    return rows;
  }

  function makeTooltip() {
    let el = document.querySelector(".tooltip");
    if (!el) { el = document.createElement("div"); el.className = "tooltip"; document.body.appendChild(el); }
    return el;
  }
  function showTooltip(evt, node) {
    const tip = makeTooltip();
    tip.textContent = ""; tip.appendChild(node);
    tip.style.opacity = "1";
    let x = evt.clientX + 14, y = evt.clientY + 14;
    tip.style.left = x + "px"; tip.style.top = y + "px";
    const rect = tip.getBoundingClientRect();
    if (rect.right > window.innerWidth) tip.style.left = (evt.clientX - rect.width - 14) + "px";
    if (rect.bottom > window.innerHeight) tip.style.top = (evt.clientY - rect.height - 14) + "px";
  }
  function hideTooltip() { const t = document.querySelector(".tooltip"); if (t) t.style.opacity = "0"; }

  let allRows = [];
  // state.products: TÜRİB'deki gibi seçili urun_adi değerlerinin kümesi —
  // her zaman o anki state.group kapsamının alt kümesi (bkz. buildProductPicker).
  const state = { dateStart: null, dateEnd: null, products: new Set(), group: null };

  function currentRows() {
    return allRows.filter(r => {
      if (hasProductPicker && state.products.size && !state.products.has(r.urun_adi)) return false;
      if (state.dateStart && r.trade_date < state.dateStart) return false;
      if (state.dateEnd && r.trade_date > state.dateEnd) return false;
      return true;
    });
  }

  // Seçili ürünleri sabit (alfabetik) bir sırayla döndürür — grafik/legend/
  // KPI/çip renkleri hep bu sırayla eşleşsin.
  function selectedSorted() {
    return [...state.products].sort((a, b) => a.localeCompare(b, "tr"));
  }
  // Tek ürün seçiliyken (ya da hasProductPicker yokken) eski tek renkli
  // görünümü korumak için, çoklu seçimde her ürüne kendi rengini verir.
  function colorForProduct(product) {
    if (!hasProductPicker) return LINE_COLOR;
    const selected = selectedSorted();
    if (selected.length <= 1) return LINE_COLOR;
    const idx = selected.indexOf(product);
    return idx >= 0 ? DAILY_BORSA_CAT_COLORS[idx % DAILY_BORSA_CAT_COLORS.length] : LINE_COLOR;
  }

  // Tonaj grafiği her zaman seçili TÜM ürünlerin toplamını gösterir (fiyat
  // serileriyle karışmaz) — her (tarih, ürün) satırının miktarını tarihe
  // göre topluyoruz.
  function combinedDateSeries(rows) {
    const byDate = new Map();
    rows.forEach(r => {
      const e = byDate.get(r.trade_date) || { ton: 0 };
      e.ton += (r.toplam_kilo || 0) / 1000;
      byDate.set(r.trade_date, e);
    });
    return [...byDate.entries()].map(([date, e]) => ({ date, ton: e.ton })).sort((a, b) => a.date.localeCompare(b.date));
  }

  // DB zaten günlük özet tuttuğu için satır = grafik noktası; sadece
  // alan adlarını çeviriyoruz (kg->ton, TL/kg->TL/ton), ayrıca toplama yapmıyoruz.
  // GTB gibi fiyatları zaten TL/ton tutan kaynaklarda scalePrice ×1000
  // uygulamaz (bkz. cfg.rawIsTlPerTon).
  function toSeries(rows) {
    return [...rows]
      .sort((a, b) => a.trade_date.localeCompare(b.trade_date))
      .map(r => ({
        date: r.trade_date,
        price: scalePrice(r.ort_fiyat),
        minPrice: scalePrice(r.min_fiyat),
        maxPrice: scalePrice(r.max_fiyat),
        ton: (r.toplam_kilo || 0) / 1000,
      }));
  }

  function overallWeightedAvg(rows) {
    if (!hasQty) {
      const vals = rows.map(r => r.ort_fiyat).filter(v => v != null);
      return vals.length ? scalePrice(vals.reduce((s, v) => s + v, 0) / vals.length) : null;
    }
    let sumPriceKg = 0, sumKg = 0;
    rows.forEach(r => {
      if (r.ort_fiyat == null || r.toplam_kilo == null) return;
      sumPriceKg += r.ort_fiyat * r.toplam_kilo;
      sumKg += r.toplam_kilo;
    });
    return sumKg > 0 ? scalePrice(sumPriceKg / sumKg) : null;
  }

  function renderPriceLegend(perProduct) {
    const el = document.getElementById(`${id}-price-legend`);
    el.textContent = "";
    if (perProduct.length > 1) {
      perProduct.forEach(s => {
        const key = document.createElement("span");
        key.className = "key";
        const sw = document.createElement("span");
        sw.className = "swatch-line";
        sw.style.background = s.color; sw.style.borderColor = s.color;
        key.appendChild(sw);
        key.appendChild(document.createTextNode(s.product));
        el.appendChild(key);
      });
      return;
    }
    [[ttA("legendAvg"), false], [tt("legendMax"), true], [tt("legendMin"), true]].forEach(([label, dashed]) => {
      const key = document.createElement("span");
      key.className = "key";
      const sw = document.createElement("span");
      sw.className = "swatch-line" + (dashed ? " dashed" : "");
      sw.style.background = dashed ? "none" : LINE_COLOR;
      sw.style.borderColor = LINE_COLOR;
      key.appendChild(sw);
      key.appendChild(document.createTextNode(label));
      el.appendChild(key);
    });
  }

  function buildGappedPath(points, field, xScale, yScale) {
    let d = "";
    let drawing = false;
    points.forEach((p, i) => {
      const v = p[field];
      if (v == null) { drawing = false; return; }
      d += (drawing ? "L" : "M") + xScale(i) + "," + yScale(v) + " ";
      drawing = true;
    });
    return d.trim();
  }

  // perProduct: [{ product, color, points }] — tek ürün seçiliyken eski
  // görünüm (alan dolgusu + kesikli en yüksek/en düşük + kalın ortalama
  // çizgisi) birebir korunur; birden çok ürün seçiliyken (TÜRİB'deki gibi)
  // her biri kendi renginde düz bir çizgi olarak çizilir.
  function drawPriceChart(perProduct) {
    const svg = document.getElementById(`${id}-chart`);
    svg.textContent = "";
    svg.setAttribute("viewBox", "0 0 " + CHART_W + " " + CHART_H);

    const allDates = [...new Set(perProduct.flatMap(s => s.points.map(p => p.date)))].sort();
    if (!allDates.length) {
      const t = document.createElementNS("http://www.w3.org/2000/svg", "text");
      t.setAttribute("x", PADL); t.setAttribute("y", CHART_H / 2); t.setAttribute("class", "axis-label");
      t.textContent = tt("noDataChart");
      svg.appendChild(t);
      return;
    }

    const multi = perProduct.length > 1;
    const xStep = allDates.length > 1 ? (CHART_W - PADL - PADR) / (allDates.length - 1) : 0;
    const xScale = i => allDates.length > 1 ? PADL + i * xStep : (PADL + (CHART_W - PADR)) / 2;

    const aligned = perProduct.map(s => {
      const byDate = new Map(s.points.map(p => [p.date, p]));
      return { product: s.product, color: s.color, points: allDates.map(d => byDate.get(d) || { date: d, price: null, minPrice: null, maxPrice: null }) };
    });

    const allVals = aligned.flatMap(s => s.points.flatMap(p => multi ? [p.price] : [p.price, p.minPrice, p.maxPrice])).filter(v => v != null);
    const minVal = Math.min(...allVals), maxVal = Math.max(...allVals);
    const span = maxVal - minVal || Math.abs(maxVal) || 1;
    const yPad = span * 0.1;
    const yScale = v => CHART_H - PADB - ((v - minVal + yPad) / (span + 2 * yPad)) * (CHART_H - PADB - PADT);

    for (let g = 0; g <= 3; g++) {
      const y = PADT + (g * (CHART_H - PADB - PADT)) / 3;
      const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
      line.setAttribute("class", "gridline");
      line.setAttribute("x1", PADL); line.setAttribute("x2", CHART_W - PADR);
      line.setAttribute("y1", y); line.setAttribute("y2", y);
      svg.appendChild(line);
      const t = document.createElementNS("http://www.w3.org/2000/svg", "text");
      t.setAttribute("x", PADL - 8); t.setAttribute("y", y + 3);
      t.setAttribute("text-anchor", "end"); t.setAttribute("class", "axis-label");
      t.textContent = Math.round(maxVal + yPad - (g * (span + 2 * yPad)) / 3).toLocaleString(LOCALES[lang]);
      svg.appendChild(t);
    }

    const minLabelGap = 56;
    const tickEvery = Math.max(1, Math.ceil(minLabelGap / Math.max(xStep, 1)));
    allDates.forEach((date, i) => {
      const isLast = i === allDates.length - 1;
      if (i % tickEvery !== 0 && !isLast) return;
      if (isLast && allDates.length > 1 && (allDates.length - 1) % tickEvery !== 0) {
        const prevShown = Math.floor((allDates.length - 1) / tickEvery) * tickEvery;
        if ((allDates.length - 1 - prevShown) * xStep < minLabelGap) return;
      }
      const t = document.createElementNS("http://www.w3.org/2000/svg", "text");
      t.setAttribute("x", xScale(i)); t.setAttribute("y", CHART_H - 5);
      t.setAttribute("text-anchor", "middle"); t.setAttribute("class", "axis-label");
      t.textContent = fmtDateShort(date);
      svg.appendChild(t);
    });

    const hoverLine = document.createElementNS("http://www.w3.org/2000/svg", "line");
    hoverLine.setAttribute("class", "baseline");
    hoverLine.setAttribute("y1", PADT); hoverLine.setAttribute("y2", CHART_H - PADB);
    hoverLine.style.opacity = "0";
    svg.appendChild(hoverLine);

    if (!multi) {
      const points = aligned[0].points;
      const avgPts = points.map((p, i) => [xScale(i), yScale(p.price)]);
      if (avgPts.length === 1) {
        const dot = document.createElementNS("http://www.w3.org/2000/svg", "circle");
        dot.setAttribute("cx", avgPts[0][0]); dot.setAttribute("cy", avgPts[0][1]); dot.setAttribute("r", "4");
        dot.setAttribute("fill", LINE_COLOR);
        svg.appendChild(dot);
      } else {
        const gradId = `${id}AreaGradient`;
        const defs = document.createElementNS("http://www.w3.org/2000/svg", "defs");
        const grad = document.createElementNS("http://www.w3.org/2000/svg", "linearGradient");
        grad.setAttribute("id", gradId);
        grad.setAttribute("x1", "0"); grad.setAttribute("y1", "0"); grad.setAttribute("x2", "0"); grad.setAttribute("y2", "1");
        const stop1 = document.createElementNS("http://www.w3.org/2000/svg", "stop");
        stop1.setAttribute("offset", "0%"); stop1.setAttribute("stop-color", LINE_COLOR); stop1.setAttribute("stop-opacity", "0.18");
        const stop2 = document.createElementNS("http://www.w3.org/2000/svg", "stop");
        stop2.setAttribute("offset", "100%"); stop2.setAttribute("stop-color", LINE_COLOR); stop2.setAttribute("stop-opacity", "0");
        grad.appendChild(stop1); grad.appendChild(stop2);
        defs.appendChild(grad);
        svg.appendChild(defs);

        const baseline = CHART_H - PADB;
        const areaD = "M" + avgPts[0][0] + "," + baseline + " " + avgPts.map(p => "L" + p[0] + "," + p[1]).join(" ") + " L" + avgPts[avgPts.length - 1][0] + "," + baseline + " Z";
        const area = document.createElementNS("http://www.w3.org/2000/svg", "path");
        area.setAttribute("d", areaD);
        area.setAttribute("fill", "url(#" + gradId + ")");
        area.setAttribute("stroke", "none");
        svg.appendChild(area);

        ["maxPrice", "minPrice"].forEach(field => {
          const d = buildGappedPath(points, field, xScale, yScale);
          if (!d) return;
          const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
          path.setAttribute("d", d);
          path.setAttribute("stroke", LINE_COLOR); path.setAttribute("stroke-width", "1.5");
          path.setAttribute("stroke-dasharray", "5 4"); path.setAttribute("opacity", "0.6");
          path.setAttribute("fill", "none"); path.setAttribute("stroke-linecap", "round");
          svg.appendChild(path);
        });

        const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
        path.setAttribute("d", avgPts.map((p, i) => (i === 0 ? "M" : "L") + p[0] + "," + p[1]).join(" "));
        path.setAttribute("stroke", LINE_COLOR); path.setAttribute("stroke-width", "3");
        path.setAttribute("fill", "none"); path.setAttribute("stroke-linejoin", "round"); path.setAttribute("stroke-linecap", "round");
        svg.appendChild(path);

        const lastPt = avgPts[avgPts.length - 1];
        const endDot = document.createElementNS("http://www.w3.org/2000/svg", "circle");
        endDot.setAttribute("cx", lastPt[0]); endDot.setAttribute("cy", lastPt[1]); endDot.setAttribute("r", "4.5");
        endDot.setAttribute("fill", "var(--surface-1)"); endDot.setAttribute("stroke", LINE_COLOR); endDot.setAttribute("stroke-width", "2.5");
        svg.appendChild(endDot);
      }
    } else {
      aligned.forEach(s => {
        let d = ""; let drawing = false;
        s.points.forEach((p, i) => {
          if (p.price == null) { drawing = false; return; }
          d += (drawing ? "L" : "M") + xScale(i) + "," + yScale(p.price) + " ";
          drawing = true;
        });
        if (d.trim()) {
          const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
          path.setAttribute("d", d.trim());
          path.setAttribute("stroke", s.color); path.setAttribute("stroke-width", "2.5");
          path.setAttribute("fill", "none"); path.setAttribute("stroke-linejoin", "round"); path.setAttribute("stroke-linecap", "round");
          svg.appendChild(path);
        }
        for (let i = s.points.length - 1; i >= 0; i--) {
          if (s.points[i].price != null) {
            const endDot = document.createElementNS("http://www.w3.org/2000/svg", "circle");
            endDot.setAttribute("cx", xScale(i)); endDot.setAttribute("cy", yScale(s.points[i].price)); endDot.setAttribute("r", "4");
            endDot.setAttribute("fill", "var(--surface-1)"); endDot.setAttribute("stroke", s.color); endDot.setAttribute("stroke-width", "2.5");
            svg.appendChild(endDot);
            break;
          }
        }
      });
    }

    const hitLayer = document.createElementNS("http://www.w3.org/2000/svg", "g");
    allDates.forEach((date, i) => {
      const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
      const hitW = Math.max(xStep, 6);
      rect.setAttribute("x", xScale(i) - hitW / 2); rect.setAttribute("y", PADT);
      rect.setAttribute("width", hitW); rect.setAttribute("height", CHART_H - PADB - PADT);
      rect.setAttribute("fill", "transparent"); rect.style.cursor = "pointer";
      rect.tabIndex = 0;
      const showFn = evt => {
        hoverLine.setAttribute("x1", xScale(i)); hoverLine.setAttribute("x2", xScale(i));
        hoverLine.style.opacity = "1";
        const wrap = document.createElement("div");
        const ttl = document.createElement("div"); ttl.className = "ttl"; ttl.textContent = fmtDateFull(date);
        wrap.appendChild(ttl);
        if (!multi) {
          const p = aligned[0].points[i];
          [[ttA("tooltipAvg"), p.price], [tt("tooltipMax"), p.maxPrice], [tt("tooltipMin"), p.minPrice]].forEach(([label, val]) => {
            const row = document.createElement("div"); row.className = "row";
            const l = document.createElement("span"); l.textContent = label + ": ";
            const v = document.createElement("span"); v.className = "val"; v.textContent = fmtPriceTon(val);
            row.appendChild(l); row.appendChild(v);
            wrap.appendChild(row);
          });
        } else {
          aligned.forEach(s => {
            const p = s.points[i];
            if (p.price == null) return;
            const row = document.createElement("div"); row.className = "row";
            const l = document.createElement("span");
            const dot = document.createElement("span"); dot.textContent = "● "; dot.style.color = s.color;
            l.appendChild(dot);
            l.appendChild(document.createTextNode(s.product + ": "));
            const v = document.createElement("span"); v.className = "val"; v.textContent = fmtPriceTon(p.price);
            row.appendChild(l); row.appendChild(v);
            wrap.appendChild(row);
          });
        }
        showTooltip(evt, wrap);
      };
      rect.addEventListener("pointermove", showFn);
      rect.addEventListener("focus", showFn);
      rect.addEventListener("pointerleave", () => { hoverLine.style.opacity = "0"; hideTooltip(); });
      rect.addEventListener("blur", () => { hoverLine.style.opacity = "0"; hideTooltip(); });
      hitLayer.appendChild(rect);
    });
    svg.appendChild(hitLayer);
  }

  function drawTonnageChart(points) {
    const svg = document.getElementById(`${id}-tonnage-chart`);
    svg.textContent = "";
    svg.setAttribute("viewBox", "0 0 " + CHART_W + " " + TON_CHART_H);
    if (!points.length) {
      const t = document.createElementNS("http://www.w3.org/2000/svg", "text");
      t.setAttribute("x", PADL); t.setAttribute("y", TON_CHART_H / 2); t.setAttribute("class", "axis-label");
      t.textContent = tt("noDataChart");
      svg.appendChild(t);
      return;
    }
    const xStep = points.length > 1 ? (CHART_W - PADL - PADR) / (points.length - 1) : 0;
    const xScale = i => points.length > 1 ? PADL + i * xStep : (PADL + (CHART_W - PADR)) / 2;
    const maxTon = Math.max(...points.map(p => p.ton), 1);
    const yScale = v => TON_CHART_H - TON_PADB - (v / maxTon) * (TON_CHART_H - TON_PADB - TON_PADT);

    [0, maxTon].forEach(val => {
      const y = yScale(val);
      const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
      line.setAttribute("class", "gridline");
      line.setAttribute("x1", PADL); line.setAttribute("x2", CHART_W - PADR);
      line.setAttribute("y1", y); line.setAttribute("y2", y);
      svg.appendChild(line);
      const t = document.createElementNS("http://www.w3.org/2000/svg", "text");
      t.setAttribute("x", PADL - 8); t.setAttribute("y", y + 3);
      t.setAttribute("text-anchor", "end"); t.setAttribute("class", "axis-label");
      t.textContent = fmtTon(val);
      svg.appendChild(t);
    });

    const minLabelGap = 56;
    const tickEvery = Math.max(1, Math.ceil(minLabelGap / Math.max(xStep, 1)));
    points.forEach((p, i) => {
      const isLast = i === points.length - 1;
      if (i % tickEvery !== 0 && !isLast) return;
      if (isLast && points.length > 1 && (points.length - 1) % tickEvery !== 0) {
        const prevShown = Math.floor((points.length - 1) / tickEvery) * tickEvery;
        if ((points.length - 1 - prevShown) * xStep < minLabelGap) return;
      }
      const t = document.createElementNS("http://www.w3.org/2000/svg", "text");
      t.setAttribute("x", xScale(i)); t.setAttribute("y", TON_CHART_H - 5);
      t.setAttribute("text-anchor", "middle"); t.setAttribute("class", "axis-label");
      t.textContent = fmtDateShort(p.date);
      svg.appendChild(t);
    });

    const barW = Math.max(2, Math.min(xStep * 0.6, 14));
    const hitLayer = document.createElementNS("http://www.w3.org/2000/svg", "g");
    points.forEach((p, i) => {
      const x = xScale(i);
      const y = yScale(p.ton);
      const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
      rect.setAttribute("x", x - barW / 2); rect.setAttribute("y", y);
      rect.setAttribute("width", barW); rect.setAttribute("height", Math.max(0, (TON_CHART_H - TON_PADB) - y));
      rect.setAttribute("fill", LINE_COLOR); rect.setAttribute("opacity", "0.55"); rect.setAttribute("rx", "1.5");
      svg.appendChild(rect);

      const hit = document.createElementNS("http://www.w3.org/2000/svg", "rect");
      const hitW = Math.max(xStep, 6);
      hit.setAttribute("x", x - hitW / 2); hit.setAttribute("y", TON_PADT);
      hit.setAttribute("width", hitW); hit.setAttribute("height", TON_CHART_H - TON_PADB - TON_PADT);
      hit.setAttribute("fill", "transparent"); hit.style.cursor = "pointer";
      hit.tabIndex = 0;
      const showFn = evt => {
        const wrap = document.createElement("div");
        const ttl = document.createElement("div"); ttl.className = "ttl"; ttl.textContent = fmtDateFull(p.date);
        wrap.appendChild(ttl);
        const row = document.createElement("div"); row.className = "row";
        const v = document.createElement("span"); v.className = "val"; v.textContent = fmtTon(p.ton);
        row.appendChild(v);
        wrap.appendChild(row);
        showTooltip(evt, wrap);
      };
      hit.addEventListener("pointermove", showFn);
      hit.addEventListener("focus", showFn);
      hit.addEventListener("pointerleave", hideTooltip);
      hit.addEventListener("blur", hideTooltip);
      hitLayer.appendChild(hit);
    });
    svg.appendChild(hitLayer);
  }

  // rows: o anki filtrelerle TÜM seçili ürünlerin birleşik satırları (toplam
  // hacim/yağ için); perProduct: her seçili ürünün kendi fiyat serisi —
  // birden çok ürün seçiliyken her biri kendi rengiyle etiketli ayrı kutu
  // (bkz. TÜRİB'deki aynı desen).
  function renderKpis(rows, perProduct) {
    const el = document.getElementById(`${id}-kpi-row`);
    el.textContent = "";
    const multi = perProduct.length > 1;
    const tiles = [];
    perProduct.forEach(s => {
      const prodRows = s.product != null ? rows.filter(r => r.urun_adi === s.product) : rows;
      const prefix = multi ? s.product + " — " : "";
      tiles.push({ color: multi ? s.color : null, label: prefix + ttA("kpiAvgPrice"), value: fmtPriceTon(overallWeightedAvg(prodRows)) });
      tiles.push({ color: multi ? s.color : null, label: prefix + tt("kpiLastPrice"), value: s.points.length ? fmtPriceTon(s.points[s.points.length - 1].price) : "—" });
    });
    if (hasQty) {
      tiles.push({ color: null, label: tt("kpiTotalVolume"), value: fmtTon(rows.reduce((s, r) => s + (r.toplam_kilo || 0) / 1000, 0)) });
    }
    if (hasYag) {
      // İkisi de kiloyla ağırlıklı: dönemdeki toplam yağ / toplam kilo, ve
      // ödenen toplam TL / içerdiği toplam yağ tonu.
      let sumYagKg = 0, sumKg = 0, sumTl = 0;
      rows.forEach(r => {
        if (r.ort_yag == null || r.toplam_kilo == null || r.ort_fiyat == null) return;
        sumYagKg += r.toplam_kilo * r.ort_yag / 100;
        sumKg += r.toplam_kilo;
        sumTl += r.toplam_kilo * r.ort_fiyat;
      });
      tiles.push({ color: null, label: tt("kpiAvgYag"), value: fmtPct(sumKg ? sumYagKg / sumKg * 100 : null) });
      tiles.push({ color: null, label: tt("kpiYagCost"), value: fmtPriceTon(sumYagKg ? scalePrice(sumTl / sumYagKg) : null) });
    }
    tiles.forEach(t => {
      const tile = document.createElement("div");
      tile.className = "stat-tile";
      const l = document.createElement("div"); l.className = "label";
      if (t.color) {
        const dot = document.createElement("span"); dot.textContent = "● "; dot.style.color = t.color;
        l.appendChild(dot);
      }
      l.appendChild(document.createTextNode(t.label));
      const v = document.createElement("div"); v.className = "value num"; v.textContent = t.value;
      tile.appendChild(l); tile.appendChild(v);
      el.appendChild(tile);
    });
  }

  function renderTable(rows) {
    const thead = document.getElementById(`${id}-thead`);
    const tbody = document.getElementById(`${id}-tbody`);
    const foot = document.getElementById(`${id}-table-foot`);
    thead.textContent = ""; tbody.textContent = ""; foot.textContent = "";
    const multi = hasProductPicker && state.products.size > 1;
    const cols = [tt("thDate")]
      .concat(multi ? [tt("thProduct")] : [])
      .concat([tt("thMin"), tt("thMax"), ttA("thAvg")])
      .concat(hasQty ? [tt("thQty")] : [])
      .concat(hasCount ? [tt("thCount")] : [])
      .concat(hasYag ? [tt("thYag"), tt("thYagCost")] : []);
    cols.forEach(c => { const th = document.createElement("th"); th.textContent = c; thead.appendChild(th); });

    const sorted = [...rows].sort((a, b) => b.trade_date.localeCompare(a.trade_date) || (a.urun_adi || "").localeCompare(b.urun_adi || "", "tr"));
    const info = paginateRows(sorted, tablePage, rowLimit);
    tablePage = info.page;
    info.slice.forEach(r => {
      const tr = document.createElement("tr");
      const cells = [fmtDateFull(r.trade_date)]
        .concat(multi ? [r.urun_adi] : [])
        .concat([
          fmtPriceTon(scalePrice(r.min_fiyat)),
          fmtPriceTon(scalePrice(r.max_fiyat)),
          fmtPriceTon(scalePrice(r.ort_fiyat)),
        ])
        .concat(hasQty ? [fmtTon((r.toplam_kilo || 0) / 1000)] : [])
        .concat(hasCount ? [String(r.islem_adet ?? "—")] : [])
        .concat(hasYag ? [fmtPct(r.ort_yag), fmtPriceTon(yagCost(r))] : []);
      cells.forEach(c => { const td = document.createElement("td"); td.textContent = c; tr.appendChild(td); });
      tbody.appendChild(tr);
    });
    updatePagerUI(id, info);
  }

  function exportCsv(rows) {
    const cols = ["trade_date", "urun_adi", "min_fiyat", "max_fiyat", "ort_fiyat"]
      .concat(hasQty ? ["toplam_kilo"] : [])
      .concat(hasCount ? ["islem_adet"] : [])
      .concat(hasYag ? ["ort_yag", "yag_maliyeti_tl_ton"] : []);
    const esc = v => {
      const s = v == null ? "" : String(v);
      return /[",\n;]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const val = (r, c) => c === "yag_maliyeti_tl_ton" ? yagCost(r) : r[c];
    const lines = [cols.join(";")].concat(rows.map(r => cols.map(c => esc(val(r, c))).join(";")));
    const blob = new Blob(["﻿" + lines.join("\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${id}-gunluk-ozet-` + new Date().toISOString().slice(0, 10) + ".csv";
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function renderAll() {
    tablePage = 0; // filtre değişince sayfa 1'e dönülür — eski sayfa artık anlamsız
    const rows = currentRows();
    const selected = hasProductPicker ? selectedSorted() : [null];
    const perProduct = selected.map(product => ({
      product,
      color: colorForProduct(product),
      points: toSeries(product == null ? rows : rows.filter(r => r.urun_adi === product)),
    }));
    if (hasProductPicker) {
      document.getElementById(`${id}-chart-title`).textContent = tt("chartTitle") + " — " + selected.join(" + ");
    }
    renderPriceLegend(perProduct);
    drawPriceChart(perProduct);
    if (hasQty) drawTonnageChart(combinedDateSeries(rows));
    renderKpis(rows, perProduct);
    renderTable(rows);
  }

  // GTB gibi miktar verisi olmayan kaynaklarda tonaj grafiği hiç anlamlı
  // değil — bir kere gizleniyor, her renderAll'da tekrar çizilmiyor.
  if (!hasQty) {
    document.getElementById(`${id}-tonnage-title`).style.display = "none";
    document.getElementById(`${id}-tonnage-chart`).style.display = "none";
  }

  // GTB/ÇTB/PTB gibi günde çok ürünlü kaynaklarda TÜRİB'deki gibi kademeli +
  // çoklu seçim sunuyoruz: önce Ürün Grubu (BUĞDAY/ARPA/MISIR gibi, tek
  // seçim), sonra o grubun altındaki Çeşitler (çoklu seçim toggle, birden
  // fazla seçiliyken her biri kendi rengiyle gösterilir — bkz. colorForProduct).
  function buildProductPicker() {
    if (!hasProductPicker) return;
    const groupContainer = document.getElementById(`${id}-product-group`);
    const variantContainer = document.getElementById(`${id}-product-picker`);
    if (!groupContainer || !variantContainer || !allRows.length) return;
    const allProducts = [...new Set(allRows.map(r => r.urun_adi))];
    // cfg.groupOfRow: ürün adı tek başına grubu belli etmeyen kaynaklar için
    // (ETB'de "An.Kır.Sert Buğ(2.Der)" gibi kısaltmalar) satırın kendi grup
    // alanlarına bakan özel gruplama.
    const groupOfName = new Map();
    allRows.forEach(r => {
      if (!groupOfName.has(r.urun_adi)) groupOfName.set(r.urun_adi, cfg.groupOfRow ? cfg.groupOfRow(r) : baseCommodityGroup(r.urun_adi));
    });
    const parsed = allProducts.map(p => ({ full: p, group: groupOfName.get(p) }));

    function pickDefaultForGroup(group) {
      // Görünen sırayla aynı (alfabetik) — varsayılan çeşit ilk çip olsun.
      const candidates = parsed.filter(p => p.group === group).sort((a, b) => a.full.localeCompare(b.full, "tr"));
      const def = (cfg.defaultProduct && candidates.find(p => p.full === cfg.defaultProduct)) || candidates[0];
      return def ? new Set([def.full]) : new Set();
    }

    // artık mevcut olmayan ürünleri seçili kümeden temizle
    for (const p of [...state.products]) {
      if (!allProducts.includes(p)) state.products.delete(p);
    }

    const groups = [...new Set(parsed.map(p => p.group))].sort((a, b) => a.localeCompare(b, "tr"));
    if (!groups.length) return;
    if (!state.group || !groups.includes(state.group) || !state.products.size) {
      // Kullanıcının açık talebi: her veri setinde varsayılan ürün Mısır
      // olsun. cfg.defaultProduct TAM varyant adını (ör. GTB'de belirli bir
      // sınıf) eşleştirir; cfg.defaultGroup ise sadece ürün GRUBUNU seçer
      // (o grubun ilk varyantı otomatik seçilir) — kaynakta Mısır'ın tam
      // adını bilmeye gerek kalmadan PTB gibi kaynaklarda kullanılabilir.
      const defEntry = cfg.defaultProduct && parsed.find(p => p.full === cfg.defaultProduct);
      const preferredGroup = cfg.defaultGroup && groups.includes(cfg.defaultGroup) ? cfg.defaultGroup : null;
      state.group = defEntry ? defEntry.group : (preferredGroup || groups[0]);
      state.products = pickDefaultForGroup(state.group);
    }

    groupContainer.textContent = "";
    groups.forEach(g => {
      const btn = document.createElement("button");
      btn.className = "chip" + (g === state.group ? " active" : "");
      btn.type = "button";
      btn.textContent = g;
      btn.addEventListener("click", () => {
        state.group = g;
        state.products = pickDefaultForGroup(g);
        buildProductPicker();
        renderAll();
      });
      groupContainer.appendChild(btn);
    });

    const variants = parsed.filter(p => p.group === state.group).sort((a, b) => a.full.localeCompare(b.full, "tr"));
    const multi = state.products.size > 1;
    variantContainer.textContent = "";
    variants.forEach(v => {
      const active = state.products.has(v.full);
      const btn = document.createElement("button");
      btn.className = "chip" + (active ? " active" : "");
      btn.type = "button";
      btn.setAttribute("aria-pressed", String(active));
      if (active && multi) {
        const sw = document.createElement("span");
        sw.className = "swatch";
        sw.style.background = colorForProduct(v.full);
        btn.appendChild(sw);
      }
      btn.appendChild(document.createTextNode(v.full));
      btn.addEventListener("click", () => {
        if (state.products.has(v.full)) {
          if (state.products.size > 1) state.products.delete(v.full); // en az 1 ürün seçili kalmalı
        } else {
          state.products.add(v.full);
        }
        buildProductPicker();
        renderAll();
      });
      variantContainer.appendChild(btn);
    });
  }

  function buildDateControls() {
    const startInput = document.getElementById(`${id}-date-start`);
    const endInput = document.getElementById(`${id}-date-end`);
    if (!allRows.length) { renderAll(); return; }
    const allDates = allRows.map(r => r.trade_date).sort();
    const minDate = allDates[0], maxDate = allDates[allDates.length - 1];
    startInput.min = minDate; startInput.max = maxDate;
    endInput.min = minDate; endInput.max = maxDate;
    startInput.value = minDate; endInput.value = maxDate;

    function setActivePreset(btn) {
      document.querySelectorAll(`#${id}-period-presets .seg`).forEach(b => b.classList.toggle("active", b === btn));
    }
    function applyPreset(preset) {
      if (preset === "all") {
        state.dateStart = null; state.dateEnd = null;
        startInput.value = minDate; endInput.value = maxDate;
      } else {
        const end = new Date(maxDate + "T00:00:00");
        const start = new Date(end);
        start.setDate(start.getDate() - Number(preset) + 1);
        const startIso = start.toISOString().slice(0, 10);
        state.dateStart = startIso < minDate ? minDate : startIso;
        state.dateEnd = maxDate;
        startInput.value = state.dateStart; endInput.value = state.dateEnd;
      }
      renderAll();
    }
    document.querySelectorAll(`#${id}-period-presets .seg`).forEach(btn => {
      btn.addEventListener("click", () => { setActivePreset(btn); applyPreset(btn.dataset.preset); });
    });
    startInput.addEventListener("change", () => { state.dateStart = startInput.value || null; setActivePreset(null); renderAll(); });
    endInput.addEventListener("change", () => { state.dateEnd = endInput.value || null; setActivePreset(null); renderAll(); });

    // Varsayılan "Son 90 Gün" — kullanıcının açık talebi üzerine tüm borsa
    // panellerinde standart tek bir varsayılan pencereye dönüldü ("Tüm
    // Zamanlar" hâlâ tek tıkla erişilebilir, geçmiş veri kaybolmuyor).
    setActivePreset(document.querySelector(`#${id}-period-presets .seg[data-preset="90"]`));
    applyPreset("90");
  }

  function updateAsofBadge() {
    const badge = document.getElementById(`${id}-asof-badge`);
    badge.textContent = allRows.length
      ? tt("asofPrefix") + fmtDateFull(allRows.reduce((max, r) => (r.trade_date > max ? r.trade_date : max), allRows[0].trade_date))
      : tt("asofNoData");
  }

  // Dil değişince sabit metinler (banner/etiketler/başlıklar/buton/pager)
  // yeniden yazılır, veri varsa legend/grafik/KPI/tablo da tt() ile
  // yeniden render edilir — kurumun resmi adı özel isim olduğundan hiçbir
  // dilde değiştirilmiyor (bkz. cfg.bannerStrong).
  function applyLanguage(newLang) {
    lang = newLang;
    document.getElementById(`${id}-banner-strong`).textContent = tt("bannerStrong");
    document.getElementById(`${id}-banner-body`).textContent = tt("bannerBody");
    document.getElementById(`${id}-label-daterange`).textContent = tt("dateRangeLabel");
    document.getElementById(`${id}-label-quickselect`).textContent = tt("quickSelectLabel");
    document.querySelector(`#${id}-period-presets .seg[data-preset="30"]`).textContent = tt("preset30");
    document.querySelector(`#${id}-period-presets .seg[data-preset="90"]`).textContent = tt("preset90");
    document.querySelector(`#${id}-period-presets .seg[data-preset="all"]`).textContent = tt("presetAll");
    document.getElementById(`${id}-chart-title`).textContent = tt("chartTitle");
    document.getElementById(`${id}-tonnage-title`).textContent = tt("tonnageChartTitle");
    document.getElementById(`${id}-table-title`).textContent = tt("tableTitle");
    document.getElementById(`${id}-export-btn`).textContent = tt("exportBtn");
    document.getElementById(`${id}-page-prev`).title = tt("prevPageTitle");
    document.getElementById(`${id}-page-next`).title = tt("nextPageTitle");
    if (hasProductPicker) {
      const groupLabelEl = document.getElementById(`${id}-label-product-group`);
      if (groupLabelEl) groupLabelEl.textContent = tt("productGroupLabel");
      const productLabelEl = document.getElementById(`${id}-label-product`);
      if (productLabelEl) productLabelEl.textContent = tt("productPickerLabel");
    }
    updateAsofBadge();
    if (allRows.length) renderAll();
  }
  window.__registerI18nPanel(applyLanguage);

  let loaded = false;
  window[`__${id}Tab`] = {
    onActivate() {
      if (loaded) return;
      loaded = true;
      fetchRows()
        .then(rows => {
          window.__updateStatusFromCache(id);
          lang = window.__appLang || "tr";
          allRows = rows;
          updateAsofBadge();
          buildProductPicker();
          buildDateControls();
        })
        .catch(err => {
          console.error(err);
          loaded = false; // sekmeye tekrar gelinince yeniden denensin
          document.getElementById(`${id}-asof-badge`).textContent = tt("asofError");
        });
    },
  };

  document.getElementById(`${id}-row-limit`).querySelectorAll(".seg").forEach(btn => {
    btn.addEventListener("click", () => {
      rowLimit = Number(btn.dataset.limit);
      tablePage = 0;
      document.getElementById(`${id}-row-limit`).querySelectorAll(".seg").forEach(b => b.classList.toggle("active", b === btn));
      renderTable(currentRows());
    });
  });
  document.getElementById(`${id}-page-prev`).addEventListener("click", () => {
    tablePage -= 1;
    renderTable(currentRows());
  });
  document.getElementById(`${id}-page-next`).addEventListener("click", () => {
    tablePage += 1;
    renderTable(currentRows());
  });

  document.getElementById(`${id}-export-btn`).addEventListener("click", () => {
    const rows = currentRows();
    if (!rows.length) return;
    exportCsv(rows);
  });
}

initDailySummaryBorsaPanel({
  id: "uztb", table: "uztb_fiyat", lineColorVar: "var(--series-import)",
  hasYag: true,
  bannerStrong: {
    tr: "UZTB (Uzunköprü Ticaret Borsası) günlük Salon Satışı fiyat özeti",
    en: "UZTB (Uzunköprü Ticaret Borsası) daily Trading Hall price summary",
    ru: "УЗТБ (Uzunköprü Ticaret Borsası) — суточная сводка цен торгового зала",
  },
  bannerBody: {
    tr: " — borsanın kendi günlük bülteninden her iş günü akşamı çekilir: en düşük/en yüksek/ağırlıklı ortalama fiyat, toplam miktar ve kiloyla ağırlıklı ortalama yağ oranı. Ton yağ maliyeti = ortalama fiyat ÷ yağ oranı.",
    en: " — fetched every business-day evening from the exchange's own daily bulletin: lowest/highest/weighted average price, total quantity and weight-weighted average oil content. Cost per ton of oil = average price ÷ oil content.",
    ru: " — загружается каждый рабочий вечер из собственного суточного бюллетеня биржи: минимальная/максимальная/средневзвешенная цена, общий объём и средневзвешенная по весу масличность. Цена тонны масла = средняя цена ÷ масличность.",
  },
});

// GTB, UZTB'den İKİ yönde farklı: (1) kaynakta ortalama/miktar/işlem sayısı
// YOK, sadece en az/en çok — ort_fiyat bunların ortalaması olarak
// TÜRETİLDİ (hasQty/hasCount: false devre dışı bırakır: hacim
// KPI'ları, tonaj grafiği, tablo kolonları; "Ağırlıklı Ortalama" yerine düz
// "Ortalama" etiketi kullanılır). (2) fiyatlar zaten TL/TON (UZTB/KTB/
// TÜRİB'in TL/kg'si değil) — rawIsTlPerTon: true ×1000 dönüşümünü devre
// dışı bırakır. Ayrıca günde ~12 ürün olduğundan (UZTB'nin tek emtiasından
// farklı) hasProductPicker ile bir ürün seçici chip-row ekleniyor, varsayılan
// mısır.
initDailySummaryBorsaPanel({
  id: "gtb", table: "gtb_fiyat", lineColorVar: "var(--cat-3)",
  hasQty: false, hasCount: false, rawIsTlPerTon: true,
  hasProductPicker: true, defaultProduct: "MISIR (1. GRUP - NATUREL)",
  bannerStrong: {
    tr: "GTB (Gaziantep Ticaret Borsası) günlük Salon Satışı fiyat özeti",
    en: "GTB (Gaziantep Ticaret Borsası) daily Trading Hall price summary",
    ru: "ГТБ (Gaziantep Ticaret Borsası) — суточная сводка цен торгового зала",
  },
  bannerBody: {
    tr: " — her sabah bir önceki iş gününün en düşük/en yüksek fiyatları çekilir; kaynakta ağırlıklı ortalama veya işlem hacmi verisi yok, gösterilen ortalama bu en düşük/en yüksek değerlerin ortalamasıdır.",
    en: " — each morning the previous business day's lowest/highest prices are fetched; the source has no weighted average or trade volume data, so the average shown is the midpoint of these lowest/highest values.",
    ru: " — каждое утро загружаются минимальная/максимальная цена предыдущего торгового дня; у источника нет средневзвешенной цены или данных об объёме торгов, поэтому показанное среднее — середина между этими значениями.",
  },
});

// PTB günde çok ürünlü (BUĞDAY/ARPA/MISIR/YULAF altında birçok kalite
// sınıfı) — hasProductPicker gerekiyor (GTB'dekiyle aynı mekanizma).
// Kaynakta miktar + işlem sayısı var (ÇTB ile aynı şekil). Fiyatlar TL/kg
// (TL/ton değil).
initDailySummaryBorsaPanel({
  id: "ptb", table: "ptb_fiyat", lineColorVar: "var(--cat-4)",
  hasProductPicker: true, defaultGroup: "MISIR",
  bannerStrong: {
    tr: "PTB (Polatlı Ticaret Borsası) günlük Salon Satışı fiyat özeti",
    en: "PTB (Polatlı Ticaret Borsası) daily Trading Hall price summary",
    ru: "ПТБ (Polatlı Ticaret Borsası) — суточная сводка цен торгового зала",
  },
  bannerBody: {
    tr: " — her akşam 18:00'da o günün işlemlerinden hesaplanan günlük özet (en düşük/en yüksek/ağırlıklı ortalama fiyat, toplam miktar) çekilir.",
    en: " — a daily summary (lowest/highest/weighted average price, total quantity) computed from that day's trades is fetched every evening at 18:00 (TR time).",
    ru: " — суточная сводка (минимальная/максимальная/средневзвешенная цена, общий объём), рассчитанная по сделкам дня, загружается каждый вечер в 18:00 (время Турции).",
  },
});

// ETB (Eskişehir) — günlük borsa bülteni, ürün bazında (etb/records.py).
// Ürün adları kısaltmalı ("An.Kır.Sert Buğ(2.Der)", "MISIR(SARI)") — grup,
// büyük harfe çevrilmiş adda temel emtia anahtar kelimesi aranarak, yoksa
// kaynağın kendi alt grubundan belirleniyor. Sadece KG birimli ürünler
// gösteriliyor (süt LT — TL/ton'a çevirmek anlamsız) ve "BEDEL FARKI"
// satırları (fiyat farkı ödemesi, gerçek fiyat değil) dışarıda.
function etbGroupOfRow(r) {
  const up = (r.urun_adi || "").toLocaleUpperCase("tr-TR");
  if (up.includes("BUĞ")) return "BUĞDAY";
  for (const kw of BASE_COMMODITY_KEYWORDS) {
    if (up.includes(kw)) return kw === "AYÇİÇE" ? "AYÇİÇEĞİ" : kw;
  }
  return (r.alt_grup || r.ana_grup || up).toLocaleUpperCase("tr-TR");
}
initDailySummaryBorsaPanel({
  id: "etb", table: "etb_fiyat", lineColorVar: "var(--cat-6)",
  hasProductPicker: true, defaultProduct: "MISIR(SARI)",
  extraCols: ["ana_grup", "alt_grup"],
  extraQuery: "&birim=eq.KG&urun_adi=not.ilike.*BEDEL%20FARKI*",
  groupOfRow: etbGroupOfRow,
  bannerStrong: {
    tr: "ETB (Eskişehir Ticaret Borsası) günlük borsa bülteni",
    en: "ETB (Eskişehir Ticaret Borsası) daily exchange bulletin",
    ru: "ЭТБ (Eskişehir Ticaret Borsası) — суточный биржевой бюллетень",
  },
  bannerBody: {
    tr: " — borsanın günlük bülteninden her akşam 18:00'da o günün tescil edilen tüm işlemleri ürün bazında çekilir (en düşük/en yüksek/ortalama fiyat, miktar, işlem adedi).",
    en: " — every evening at 18:00 (TR time) all trades registered that day are fetched per product from the exchange's daily bulletin (lowest/highest/average price, quantity, number of trades).",
    ru: " — каждый вечер в 18:00 (время Турции) из суточного бюллетеня биржи загружаются все зарегистрированные за день сделки по каждому продукту (минимальная/максимальная/средняя цена, объём, число сделок).",
  },
});

// EDTB (Edirne) — sadece Yağlık Ayçiçekler grubunun (tüm sınıflar) günlük
// özeti (edtb/records.py). Tek ürün, fiyatlar TL/kg.
initDailySummaryBorsaPanel({
  id: "edtb", table: "edtb_fiyat", lineColorVar: "var(--cat-8)",
  bannerStrong: {
    tr: "EDTB (Edirne Ticaret Borsası) yağlık ayçiçeği fiyatları",
    en: "EDTB (Edirne Ticaret Borsası) oil-type sunflower prices",
    ru: "ЭДТБ (Edirne Ticaret Borsası) — цены на масличный подсолнечник",
  },
  bannerBody: {
    tr: " — borsanın online bülteninden her akşam 18:00'da Yağlık Ayçiçekler grubunun (tüm sınıflar) günlük en düşük/en yüksek/ağırlıklı ortalama fiyatı ve miktarı çekilir.",
    en: " — every evening at 18:00 (TR time) the daily lowest/highest/weighted average price and quantity of the Oil-type Sunflower group (all classes) is fetched from the exchange's online bulletin.",
    ru: " — каждый вечер в 18:00 (время Турции) из онлайн-бюллетеня биржи загружаются суточные минимальная/максимальная/средневзвешенная цена и объём группы масличного подсолнечника (все классы).",
  },
});

// ÇTB (Çorum Ticaret Borsası) — PTB ile aynı şekil: günde çok ürünlü
// (hasProductPicker), miktar + işlem sayısı var, fiyatlar TL/kg.
initDailySummaryBorsaPanel({
  id: "ctb", table: "ctb_fiyat", lineColorVar: "var(--cat-5)",
  // NOT: ÇTB'de Mısır HİÇ işlem görmüyor (ürün grupları: Arpa/Ayçiçeği/
  // Buğday/Fiğ/Mercimek/Nohut/Tritikale/Yulaf) — kullanıcının "her veri
  // setinde Mısır" talebini burada gerçek bir Mısır verisi olmadığı için
  // karşılayamıyoruz; en yakın ilgili ürün olan Ayçiçeği varsayılan yapıldı.
  hasProductPicker: true, defaultGroup: "AYÇİÇEĞİ",
  bannerStrong: {
    tr: "ÇTB (Çorum Ticaret Borsası) günlük ürün fiyat özeti",
    en: "ÇTB (Çorum Ticaret Borsası) daily product price summary",
    ru: "ЧТБ (Çorum Ticaret Borsası) — суточная сводка цен",
  },
  bannerBody: {
    tr: " — her akşam 18:00'da o güne ait işlemlerden hesaplanan günlük özet (en düşük/en yüksek/ağırlıklı ortalama fiyat, toplam miktar) çekilir.",
    en: " — a daily summary (lowest/highest/weighted average price, total quantity) computed from that day's trades is fetched every evening at 18:00 (TR time).",
    ru: " — суточная сводка (минимальная/максимальная/средневзвешенная цена, общий объём), рассчитанная по сделкам дня, загружается каждый вечер в 18:00 (время Турции).",
  },
});

// ---------------------------------------------------------------------------
// KTB (Konya Ticaret Borsası) alt sekmesi — Ticaret Borsası sekmesinin
// içinde dördüncü bir kaynak. TÜRİB gibi gerçek 1 yıllık geçmiş API'si var
// (GetGunlukBulten/{tarih}), DB'de satırlar (tarih, ürün grubu, sınıf)
// kırılımında — her satır o sınıfın günlük min/ort/max fiyatı + miktarı,
// ayrıca aynı günün GRUP genelindeki (tüm sınıflar) min/ort/max fiyatı da
// taşıyor (kaynağın kendi response şekli). Grafik bu grup-geneli alanları
// kullanıyor (TÜRİB'deki gibi ayrıca ağırlıklı toplama gerekmiyor), KPI'daki
// "seçili dönem ağırlıklı ortalaması" ise sınıf satırlarının miktar ile
// tartılmasıyla hesaplanıyor (daha ince taneli, dönem bazlı doğru ortalama).
(function () {
  "use strict";

  const cfg = window.TUIK_DASHBOARD_CONFIG;
  const LINE_COLOR = "var(--series-export)";
  const CHART_W = 960, CHART_H = 240, PADL = 70, PADR = 20, PADT = 16, PADB = 28;
  const TON_CHART_H = 110, TON_PADT = 10, TON_PADB = 24;
  let rowLimit = 10;
  let tablePage = 0;
  const DEFAULT_PRODUCT = "Mısır";

  // ---------- i18n (TR/EN/RU) — sadece bu sekmenin sabit arayüz metinleri ve
  // ana ürün grubu adları çevriliyor (örn. "Mısır"); kaynaktan gelen sınıf
  // adları (sinif_adi, örn. "2.GRUP MAKARNALIK BUĞDAYLAR") Türkçe kalıyor —
  // bunlar kapalı/sabit bir küme değil, kaynağın kendi serbest metni.
  const KTB_LOCALES = { tr: "tr-TR", en: "en-US", ru: "ru-RU" };
  const KTB_STRINGS = {
    tr: {
      bannerStrong: "KTB (Konya Ticaret Borsası) günlük Satış Salonu bülteni",
      bannerBody: " — her iş günü 18:00'da o günün bülteni çekilir. Fiyatlar seçili ürün grubunun o günkü tüm sınıflarının (kalite derecelerinin) — ya da Çeşit satırından seçilen sınıfların — ağırlıklı ortalaması, en düşüğü ve en yükseğidir.",
      productGroupLabel: "Ürün Grubu",
      classLabel: "Çeşit (Sınıf)", classAll: "Tümü",
      dateRangeLabel: "Tarih Aralığı",
      quickSelectLabel: "Hızlı seçim",
      preset30: "Son 30 Gün", preset90: "Son 90 Gün", presetAll: "Tüm Zamanlar",
      chartTitlePrefix: "Fiyat eğilimi (TL/ton)",
      tonnageChartTitle: "Günlük işlem hacmi (ton)",
      tableTitle: "Günlük özet (sınıf bazında)",
      exportBtn: "Excel'e aktar (CSV)",
      prevPageTitle: "Önceki sayfa", nextPageTitle: "Sonraki sayfa",
      legendAvg: "Ağırlıklı Ortalama", legendMax: "En Yüksek", legendMin: "En Düşük",
      tooltipAvg: "Ağırlıklı Ort.", tooltipMax: "En Yüksek", tooltipMin: "En Düşük",
      noDataChart: "Bu filtrede veri yok.",
      kpiAvgPrice: "Ağırlıklı ortalama fiyat (seçili dönem)",
      kpiLastPrice: "Son fiyat",
      kpiTotalVolume: "Toplam işlem hacmi",
      kpiTotalCount: "Toplam işlem sayısı",
      thDate: "Tarih", thClass: "Sınıf", thMin: "En Düşük", thMax: "En Yüksek", thAvg: "Ort. Fiyat", thQty: "Miktar", thCount: "İşlem Sayısı",
      footAll: n => `${n} satır`,
      footLimited: (n, total) => `İlk ${n} satır gösteriliyor — toplam ${total} satır. Tümü için CSV olarak aktarın.`,
      asofLoading: "Yükleniyor…", asofPrefix: "Son veri: ", asofNoData: "Veri yok", asofError: "Veri çekilemedi",
      tonSuffix: " ton", priceSuffix: " TL/ton",
    },
    en: {
      bannerStrong: "KTB (Konya Ticaret Borsası) daily Sales Hall bulletin",
      bannerBody: " — the day's bulletin is fetched every business day at 18:00 (TR time). Prices are the quantity-weighted average, lowest and highest across all classes (quality grades) of the selected product group that day — or only the classes picked in the Variety row.",
      productGroupLabel: "Product Group",
      classLabel: "Variety (Class)", classAll: "All",
      dateRangeLabel: "Date Range",
      quickSelectLabel: "Quick select",
      preset30: "Last 30 Days", preset90: "Last 90 Days", presetAll: "All Time",
      chartTitlePrefix: "Price trend (TRY/ton)",
      tonnageChartTitle: "Daily trade volume (ton)",
      tableTitle: "Daily summary (by class)",
      exportBtn: "Export to Excel (CSV)",
      prevPageTitle: "Previous page", nextPageTitle: "Next page",
      legendAvg: "Weighted Average", legendMax: "Highest", legendMin: "Lowest",
      tooltipAvg: "Weighted Avg.", tooltipMax: "Highest", tooltipMin: "Lowest",
      noDataChart: "No data for this filter.",
      kpiAvgPrice: "Weighted average price (selected period)",
      kpiLastPrice: "Last price",
      kpiTotalVolume: "Total trade volume",
      kpiTotalCount: "Total number of trades",
      thDate: "Date", thClass: "Class", thMin: "Lowest", thMax: "Highest", thAvg: "Avg. Price", thQty: "Quantity", thCount: "Trade Count",
      footAll: n => `${n} row${n === 1 ? "" : "s"}`,
      footLimited: (n, total) => `Showing first ${n} rows — ${total} rows total. Export to CSV for all.`,
      asofLoading: "Loading…", asofPrefix: "Latest data: ", asofNoData: "No data", asofError: "Failed to fetch data",
      tonSuffix: " ton", priceSuffix: " TRY/ton",
    },
    ru: {
      bannerStrong: "КТБ (Konya Ticaret Borsası) — ежедневный бюллетень торгового зала",
      bannerBody: " — бюллетень за день загружается каждый рабочий день в 18:00 (время Турции). Цены — это средневзвешенная, минимальная и максимальная цена по всем классам (сортам) выбранной товарной группы за этот день — или только по классам, выбранным в строке «Сорт».",
      productGroupLabel: "Товарная группа",
      classLabel: "Сорт (класс)", classAll: "Все",
      dateRangeLabel: "Период",
      quickSelectLabel: "Быстрый выбор",
      preset30: "Последние 30 дней", preset90: "Последние 90 дней", presetAll: "Всё время",
      chartTitlePrefix: "Динамика цены (TRY/т)",
      tonnageChartTitle: "Суточный объём торгов (т)",
      tableTitle: "Суточная сводка (по классам)",
      exportBtn: "Экспорт в Excel (CSV)",
      prevPageTitle: "Предыдущая страница", nextPageTitle: "Следующая страница",
      legendAvg: "Средневзвешенная", legendMax: "Максимум", legendMin: "Минимум",
      tooltipAvg: "Средневзв.", tooltipMax: "Максимум", tooltipMin: "Минимум",
      noDataChart: "Нет данных для этого фильтра.",
      kpiAvgPrice: "Средневзвешенная цена (за период)",
      kpiLastPrice: "Последняя цена",
      kpiTotalVolume: "Общий объём торгов",
      kpiTotalCount: "Общее число сделок",
      thDate: "Дата", thClass: "Класс", thMin: "Минимум", thMax: "Максимум", thAvg: "Сред. цена", thQty: "Объём", thCount: "Число сделок",
      footAll: n => `${n} строк`,
      footLimited: (n, total) => `Показаны первые ${n} строк — всего ${total}. Для всех данных экспортируйте в CSV.`,
      asofLoading: "Загрузка…", asofPrefix: "Данные на: ", asofNoData: "Нет данных", asofError: "Не удалось загрузить данные",
      tonSuffix: " т", priceSuffix: " TRY/т",
    },
  };
  const KTB_PRODUCT_NAMES = {
    "Beyaz Sert Buğday": { en: "White Hard Wheat", ru: "Белая твёрдая пшеница" },
    "Diğer Beyaz Buğday": { en: "Other White Wheat", ru: "Прочая белая пшеница" },
    "Diğer Kırmızı Buğday": { en: "Other Red Wheat", ru: "Прочая красная пшеница" },
    "Kırmızı Sert Buğday": { en: "Red Hard Wheat", ru: "Красная твёрдая пшеница" },
    "Makarnalık Buğday": { en: "Durum Wheat", ru: "Твёрдая пшеница (дурум)" },
    "Arpa": { en: "Barley", ru: "Ячмень" },
    "Mısır": { en: "Corn", ru: "Кукуруза" },
    "Diğer Ürünler": { en: "Other Products", ru: "Прочая продукция" },
    "Tritikale": { en: "Triticale", ru: "Тритикале" },
    "Yulaf": { en: "Oats", ru: "Овёс" },
    "Çavdar": { en: "Rye", ru: "Рожь" },
    "Nohut": { en: "Chickpeas", ru: "Нут" },
    "Kuru Fasulye": { en: "Dry Beans", ru: "Сухая фасоль" },
    "Mercimek": { en: "Lentils", ru: "Чечевица" },
    "Çemen": { en: "Fenugreek", ru: "Пажитник" },
  };
  let lang = "tr";
  function tt(key) { return KTB_STRINGS[lang][key]; }
  // Kaynak grup adları "Mısır" gibi karışık harfli; diğer borsa sekmeleriyle
  // (ÇTB/PTB "MISIR") tutarlı olsun diye Türkçede büyük harfle gösterilir.
  function translateProduct(name) {
    if (!name) return name;
    if (lang === "tr") return name.toLocaleUpperCase("tr-TR");
    const entry = KTB_PRODUCT_NAMES[name];
    return entry ? entry[lang] : name;
  }

  function fmtPriceTon(v) {
    if (v == null || isNaN(v)) return "—";
    return v.toLocaleString(KTB_LOCALES[lang], { minimumFractionDigits: 0, maximumFractionDigits: 0 }) + tt("priceSuffix");
  }
  function fmtTon(v) {
    if (v == null || isNaN(v)) return "—";
    return v.toLocaleString(KTB_LOCALES[lang], { maximumFractionDigits: 1 }) + tt("tonSuffix");
  }
  function fmtDateShort(iso) {
    return new Date(iso + "T00:00:00").toLocaleDateString(KTB_LOCALES[lang], { day: "2-digit", month: "short" });
  }
  function fmtDateFull(iso) {
    return new Date(iso + "T00:00:00").toLocaleDateString(KTB_LOCALES[lang], { day: "numeric", month: "long", year: "numeric" });
  }

  const CACHE_TTL_MS = 3 * 60 * 60 * 1000;

  async function fetchKtbRows() {
    const cached = window.__supaCache.get("ktb", CACHE_TTL_MS);
    if (cached) return cached;
    const headers = { apikey: cfg.SUPABASE_ANON_KEY, Authorization: `Bearer ${cfg.SUPABASE_ANON_KEY}` };
    const rows = await fetchAllPagesParallel(
      `${cfg.SUPABASE_URL}/rest/v1/ktb_bulletin?select=trade_date,grup_kodu,grup_adi,sinif_adi,min_fiyat,ort_fiyat,max_fiyat,miktar,islem_sayisi,grup_min_fiyat,grup_ort_fiyat,grup_max_fiyat&order=trade_date.asc`,
      headers
    );
    window.__supaCache.set("ktb", rows);
    return rows;
  }

  function makeTooltip() {
    let el = document.querySelector(".tooltip");
    if (!el) { el = document.createElement("div"); el.className = "tooltip"; document.body.appendChild(el); }
    return el;
  }
  function showTooltip(evt, node) {
    const tip = makeTooltip();
    tip.textContent = ""; tip.appendChild(node);
    tip.style.opacity = "1";
    let x = evt.clientX + 14, y = evt.clientY + 14;
    tip.style.left = x + "px"; tip.style.top = y + "px";
    const rect = tip.getBoundingClientRect();
    if (rect.right > window.innerWidth) tip.style.left = (evt.clientX - rect.width - 14) + "px";
    if (rect.bottom > window.innerHeight) tip.style.top = (evt.clientY - rect.height - 14) + "px";
  }
  function hideTooltip() { const t = document.querySelector(".tooltip"); if (t) t.style.opacity = "0"; }

  let allRows = [];
  // classes boşsa grubun TÜM sınıfları (kaynağın kendi grup özeti) kullanılır.
  const state = { product: null, classes: new Set(), dateStart: null, dateEnd: null };

  function productRows() {
    return allRows.filter(r => r.grup_adi === state.product && (!state.classes.size || state.classes.has(r.sinif_adi)));
  }
  function currentRows() {
    return productRows().filter(r => {
      if (state.dateStart && r.trade_date < state.dateStart) return false;
      if (state.dateEnd && r.trade_date > state.dateEnd) return false;
      return true;
    });
  }

  // Grafik için: tüm sınıflar seçiliyken aynı (tarih, grup) satırlarının
  // hepsinde grup_min/ort/max_fiyat zaten aynı değeri taşıyor (kaynağın kendi
  // günlük grup özeti) — sadece tekilleştirilip TL/ton'a çevriliyor. Belirli
  // sınıflar seçiliyse o günün seçili sınıf satırlarından hesaplanıyor:
  // miktarla ağırlıklı ortalama, en düşüklerin en düşüğü, en yükseklerin en
  // yükseği. Tonaj her durumda o günün (seçili) satırlarındaki miktar toplamı.
  function dailyWeightedSeries(rows) {
    const byClass = state.classes.size > 0;
    const byDate = new Map();
    rows.forEach(r => {
      const e = byDate.get(r.trade_date) || { kg: 0, price: null, minPrice: null, maxPrice: null, pKg: 0, wKg: 0, pSum: 0, pN: 0 };
      e.kg += (r.miktar || 0);
      if (byClass) {
        if (r.ort_fiyat != null) {
          e.pSum += r.ort_fiyat; e.pN += 1;
          if (r.miktar) { e.pKg += r.ort_fiyat * r.miktar; e.wKg += r.miktar; }
        }
        if (r.min_fiyat != null) e.minPrice = e.minPrice == null ? r.min_fiyat : Math.min(e.minPrice, r.min_fiyat);
        if (r.max_fiyat != null) e.maxPrice = e.maxPrice == null ? r.max_fiyat : Math.max(e.maxPrice, r.max_fiyat);
        e.price = e.wKg ? e.pKg / e.wKg : (e.pN ? e.pSum / e.pN : null);
      } else {
        if (r.grup_ort_fiyat != null) e.price = r.grup_ort_fiyat;
        if (r.grup_min_fiyat != null) e.minPrice = r.grup_min_fiyat;
        if (r.grup_max_fiyat != null) e.maxPrice = r.grup_max_fiyat;
      }
      byDate.set(r.trade_date, e);
    });
    return [...byDate.entries()]
      .map(([date, e]) => ({
        date,
        price: e.price != null ? e.price * 1000 : null,
        minPrice: e.minPrice != null ? e.minPrice * 1000 : null,
        maxPrice: e.maxPrice != null ? e.maxPrice * 1000 : null,
        ton: e.kg / 1000,
      }))
      .filter(p => p.price != null)
      .sort((a, b) => a.date.localeCompare(b.date));
  }

  // KPI'daki dönem ağırlıklı ortalaması: sınıf satırlarının kendi fiyatını
  // kendi miktarıyla tartarak (daha ince taneli, seçili TÜM dönem için doğru
  // hacim ağırlıklı ortalama — grup_ort_fiyat günlük bazda zaten doğru ama
  // birden çok günü basitçe ortalamak hacmi görmezden gelir).
  function overallWeightedAvg(rows) {
    let sumPriceKg = 0, sumKg = 0;
    rows.forEach(r => {
      if (r.ort_fiyat == null || r.miktar == null) return;
      sumPriceKg += r.ort_fiyat * r.miktar;
      sumKg += r.miktar;
    });
    return sumKg > 0 ? (sumPriceKg / sumKg) * 1000 : null;
  }

  function renderPriceLegend() {
    const el = document.getElementById("ktb-price-legend");
    el.textContent = "";
    [
      [tt("legendAvg"), false],
      [tt("legendMax"), true],
      [tt("legendMin"), true],
    ].forEach(([label, dashed]) => {
      const key = document.createElement("span");
      key.className = "key";
      const sw = document.createElement("span");
      sw.className = "swatch-line" + (dashed ? " dashed" : "");
      sw.style.background = dashed ? "none" : LINE_COLOR;
      sw.style.borderColor = LINE_COLOR;
      key.appendChild(sw);
      key.appendChild(document.createTextNode(label));
      el.appendChild(key);
    });
  }

  function buildGappedPath(points, field, xScale, yScale) {
    let d = "";
    let drawing = false;
    points.forEach((p, i) => {
      const v = p[field];
      if (v == null) { drawing = false; return; }
      d += (drawing ? "L" : "M") + xScale(i) + "," + yScale(v) + " ";
      drawing = true;
    });
    return d.trim();
  }

  function drawPriceChart(points) {
    const svg = document.getElementById("ktb-chart");
    svg.textContent = "";
    svg.setAttribute("viewBox", "0 0 " + CHART_W + " " + CHART_H);
    if (!points.length) {
      const t = document.createElementNS("http://www.w3.org/2000/svg", "text");
      t.setAttribute("x", PADL); t.setAttribute("y", CHART_H / 2); t.setAttribute("class", "axis-label");
      t.textContent = tt("noDataChart");
      svg.appendChild(t);
      return;
    }
    const xStep = points.length > 1 ? (CHART_W - PADL - PADR) / (points.length - 1) : 0;
    const xScale = i => points.length > 1 ? PADL + i * xStep : (PADL + (CHART_W - PADR)) / 2;
    const allVals = points.flatMap(p => [p.price, p.minPrice, p.maxPrice]).filter(v => v != null);
    const minVal = Math.min(...allVals), maxVal = Math.max(...allVals);
    const span = maxVal - minVal || Math.abs(maxVal) || 1;
    const yPad = span * 0.1;
    const yScale = v => CHART_H - PADB - ((v - minVal + yPad) / (span + 2 * yPad)) * (CHART_H - PADB - PADT);

    for (let g = 0; g <= 3; g++) {
      const y = PADT + (g * (CHART_H - PADB - PADT)) / 3;
      const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
      line.setAttribute("class", "gridline");
      line.setAttribute("x1", PADL); line.setAttribute("x2", CHART_W - PADR);
      line.setAttribute("y1", y); line.setAttribute("y2", y);
      svg.appendChild(line);
      const t = document.createElementNS("http://www.w3.org/2000/svg", "text");
      t.setAttribute("x", PADL - 8); t.setAttribute("y", y + 3);
      t.setAttribute("text-anchor", "end"); t.setAttribute("class", "axis-label");
      t.textContent = Math.round(maxVal + yPad - (g * (span + 2 * yPad)) / 3).toLocaleString(KTB_LOCALES[lang]);
      svg.appendChild(t);
    }

    const minLabelGap = 56;
    const tickEvery = Math.max(1, Math.ceil(minLabelGap / Math.max(xStep, 1)));
    points.forEach((p, i) => {
      const isLast = i === points.length - 1;
      if (i % tickEvery !== 0 && !isLast) return;
      if (isLast && points.length > 1 && (points.length - 1) % tickEvery !== 0) {
        const prevShown = Math.floor((points.length - 1) / tickEvery) * tickEvery;
        if ((points.length - 1 - prevShown) * xStep < minLabelGap) return;
      }
      const t = document.createElementNS("http://www.w3.org/2000/svg", "text");
      t.setAttribute("x", xScale(i)); t.setAttribute("y", CHART_H - 5);
      t.setAttribute("text-anchor", "middle"); t.setAttribute("class", "axis-label");
      t.textContent = fmtDateShort(p.date);
      svg.appendChild(t);
    });

    const hoverLine = document.createElementNS("http://www.w3.org/2000/svg", "line");
    hoverLine.setAttribute("class", "baseline");
    hoverLine.setAttribute("y1", PADT); hoverLine.setAttribute("y2", CHART_H - PADB);
    hoverLine.style.opacity = "0";
    svg.appendChild(hoverLine);

    const avgPts = points.map((p, i) => [xScale(i), yScale(p.price)]);
    if (avgPts.length === 1) {
      const dot = document.createElementNS("http://www.w3.org/2000/svg", "circle");
      dot.setAttribute("cx", avgPts[0][0]); dot.setAttribute("cy", avgPts[0][1]); dot.setAttribute("r", "4");
      dot.setAttribute("fill", LINE_COLOR);
      svg.appendChild(dot);
    } else {
      const gradId = "ktbAreaGradient";
      const defs = document.createElementNS("http://www.w3.org/2000/svg", "defs");
      const grad = document.createElementNS("http://www.w3.org/2000/svg", "linearGradient");
      grad.setAttribute("id", gradId);
      grad.setAttribute("x1", "0"); grad.setAttribute("y1", "0"); grad.setAttribute("x2", "0"); grad.setAttribute("y2", "1");
      const stop1 = document.createElementNS("http://www.w3.org/2000/svg", "stop");
      stop1.setAttribute("offset", "0%"); stop1.setAttribute("stop-color", LINE_COLOR); stop1.setAttribute("stop-opacity", "0.18");
      const stop2 = document.createElementNS("http://www.w3.org/2000/svg", "stop");
      stop2.setAttribute("offset", "100%"); stop2.setAttribute("stop-color", LINE_COLOR); stop2.setAttribute("stop-opacity", "0");
      grad.appendChild(stop1); grad.appendChild(stop2);
      defs.appendChild(grad);
      svg.appendChild(defs);

      const baseline = CHART_H - PADB;
      const areaD = "M" + avgPts[0][0] + "," + baseline + " " + avgPts.map(p => "L" + p[0] + "," + p[1]).join(" ") + " L" + avgPts[avgPts.length - 1][0] + "," + baseline + " Z";
      const area = document.createElementNS("http://www.w3.org/2000/svg", "path");
      area.setAttribute("d", areaD);
      area.setAttribute("fill", "url(#" + gradId + ")");
      area.setAttribute("stroke", "none");
      svg.appendChild(area);

      ["maxPrice", "minPrice"].forEach(field => {
        const d = buildGappedPath(points, field, xScale, yScale);
        if (!d) return;
        const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
        path.setAttribute("d", d);
        path.setAttribute("stroke", LINE_COLOR); path.setAttribute("stroke-width", "1.5");
        path.setAttribute("stroke-dasharray", "5 4"); path.setAttribute("opacity", "0.6");
        path.setAttribute("fill", "none"); path.setAttribute("stroke-linecap", "round");
        svg.appendChild(path);
      });

      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute("d", avgPts.map((p, i) => (i === 0 ? "M" : "L") + p[0] + "," + p[1]).join(" "));
      path.setAttribute("stroke", LINE_COLOR); path.setAttribute("stroke-width", "3");
      path.setAttribute("fill", "none"); path.setAttribute("stroke-linejoin", "round"); path.setAttribute("stroke-linecap", "round");
      svg.appendChild(path);

      const lastPt = avgPts[avgPts.length - 1];
      const endDot = document.createElementNS("http://www.w3.org/2000/svg", "circle");
      endDot.setAttribute("cx", lastPt[0]); endDot.setAttribute("cy", lastPt[1]); endDot.setAttribute("r", "4.5");
      endDot.setAttribute("fill", "var(--surface-1)"); endDot.setAttribute("stroke", LINE_COLOR); endDot.setAttribute("stroke-width", "2.5");
      svg.appendChild(endDot);
    }

    const hitLayer = document.createElementNS("http://www.w3.org/2000/svg", "g");
    points.forEach((p, i) => {
      const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
      const hitW = Math.max(xStep, 6);
      rect.setAttribute("x", xScale(i) - hitW / 2); rect.setAttribute("y", PADT);
      rect.setAttribute("width", hitW); rect.setAttribute("height", CHART_H - PADB - PADT);
      rect.setAttribute("fill", "transparent"); rect.style.cursor = "pointer";
      rect.tabIndex = 0;
      const showFn = evt => {
        hoverLine.setAttribute("x1", xScale(i)); hoverLine.setAttribute("x2", xScale(i));
        hoverLine.style.opacity = "1";
        const wrap = document.createElement("div");
        const ttl = document.createElement("div"); ttl.className = "ttl"; ttl.textContent = fmtDateFull(p.date);
        wrap.appendChild(ttl);
        [[tt("tooltipAvg"), p.price], [tt("tooltipMax"), p.maxPrice], [tt("tooltipMin"), p.minPrice]].forEach(([label, val]) => {
          const row = document.createElement("div"); row.className = "row";
          const l = document.createElement("span"); l.textContent = label + ": ";
          const v = document.createElement("span"); v.className = "val"; v.textContent = fmtPriceTon(val);
          row.appendChild(l); row.appendChild(v);
          wrap.appendChild(row);
        });
        showTooltip(evt, wrap);
      };
      rect.addEventListener("pointermove", showFn);
      rect.addEventListener("focus", showFn);
      rect.addEventListener("pointerleave", () => { hoverLine.style.opacity = "0"; hideTooltip(); });
      rect.addEventListener("blur", () => { hoverLine.style.opacity = "0"; hideTooltip(); });
      hitLayer.appendChild(rect);
    });
    svg.appendChild(hitLayer);
  }

  function drawTonnageChart(points) {
    const svg = document.getElementById("ktb-tonnage-chart");
    svg.textContent = "";
    svg.setAttribute("viewBox", "0 0 " + CHART_W + " " + TON_CHART_H);
    if (!points.length) {
      const t = document.createElementNS("http://www.w3.org/2000/svg", "text");
      t.setAttribute("x", PADL); t.setAttribute("y", TON_CHART_H / 2); t.setAttribute("class", "axis-label");
      t.textContent = tt("noDataChart");
      svg.appendChild(t);
      return;
    }
    const xStep = points.length > 1 ? (CHART_W - PADL - PADR) / (points.length - 1) : 0;
    const xScale = i => points.length > 1 ? PADL + i * xStep : (PADL + (CHART_W - PADR)) / 2;
    const maxTon = Math.max(...points.map(p => p.ton), 1);
    const yScale = v => TON_CHART_H - TON_PADB - (v / maxTon) * (TON_CHART_H - TON_PADB - TON_PADT);

    [0, maxTon].forEach(val => {
      const y = yScale(val);
      const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
      line.setAttribute("class", "gridline");
      line.setAttribute("x1", PADL); line.setAttribute("x2", CHART_W - PADR);
      line.setAttribute("y1", y); line.setAttribute("y2", y);
      svg.appendChild(line);
      const t = document.createElementNS("http://www.w3.org/2000/svg", "text");
      t.setAttribute("x", PADL - 8); t.setAttribute("y", y + 3);
      t.setAttribute("text-anchor", "end"); t.setAttribute("class", "axis-label");
      t.textContent = fmtTon(val);
      svg.appendChild(t);
    });

    const minLabelGap = 56;
    const tickEvery = Math.max(1, Math.ceil(minLabelGap / Math.max(xStep, 1)));
    points.forEach((p, i) => {
      const isLast = i === points.length - 1;
      if (i % tickEvery !== 0 && !isLast) return;
      if (isLast && points.length > 1 && (points.length - 1) % tickEvery !== 0) {
        const prevShown = Math.floor((points.length - 1) / tickEvery) * tickEvery;
        if ((points.length - 1 - prevShown) * xStep < minLabelGap) return;
      }
      const t = document.createElementNS("http://www.w3.org/2000/svg", "text");
      t.setAttribute("x", xScale(i)); t.setAttribute("y", TON_CHART_H - 5);
      t.setAttribute("text-anchor", "middle"); t.setAttribute("class", "axis-label");
      t.textContent = fmtDateShort(p.date);
      svg.appendChild(t);
    });

    const barW = Math.max(2, Math.min(xStep * 0.6, 14));
    const hitLayer = document.createElementNS("http://www.w3.org/2000/svg", "g");
    points.forEach((p, i) => {
      const x = xScale(i);
      const y = yScale(p.ton);
      const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
      rect.setAttribute("x", x - barW / 2); rect.setAttribute("y", y);
      rect.setAttribute("width", barW); rect.setAttribute("height", Math.max(0, (TON_CHART_H - TON_PADB) - y));
      rect.setAttribute("fill", LINE_COLOR); rect.setAttribute("opacity", "0.55"); rect.setAttribute("rx", "1.5");
      svg.appendChild(rect);

      const hit = document.createElementNS("http://www.w3.org/2000/svg", "rect");
      const hitW = Math.max(xStep, 6);
      hit.setAttribute("x", x - hitW / 2); hit.setAttribute("y", TON_PADT);
      hit.setAttribute("width", hitW); hit.setAttribute("height", TON_CHART_H - TON_PADB - TON_PADT);
      hit.setAttribute("fill", "transparent"); hit.style.cursor = "pointer";
      hit.tabIndex = 0;
      const showFn = evt => {
        const wrap = document.createElement("div");
        const ttl = document.createElement("div"); ttl.className = "ttl"; ttl.textContent = fmtDateFull(p.date);
        wrap.appendChild(ttl);
        const row = document.createElement("div"); row.className = "row";
        const v = document.createElement("span"); v.className = "val"; v.textContent = fmtTon(p.ton);
        row.appendChild(v);
        wrap.appendChild(row);
        showTooltip(evt, wrap);
      };
      hit.addEventListener("pointermove", showFn);
      hit.addEventListener("focus", showFn);
      hit.addEventListener("pointerleave", hideTooltip);
      hit.addEventListener("blur", hideTooltip);
      hitLayer.appendChild(hit);
    });
    svg.appendChild(hitLayer);
  }

  function renderKpis(rows, series) {
    const el = document.getElementById("ktb-kpi-row");
    el.textContent = "";
    const tiles = [
      [tt("kpiAvgPrice"), fmtPriceTon(overallWeightedAvg(rows))],
      [tt("kpiLastPrice"), series.length ? fmtPriceTon(series[series.length - 1].price) : "—"],
      [tt("kpiTotalVolume"), fmtTon(rows.reduce((s, r) => s + (r.miktar || 0) / 1000, 0))],
      [tt("kpiTotalCount"), String(rows.reduce((s, r) => s + (r.islem_sayisi || 0), 0))],
    ];
    tiles.forEach(([label, value]) => {
      const tile = document.createElement("div");
      tile.className = "stat-tile";
      const l = document.createElement("div"); l.className = "label"; l.textContent = label;
      const v = document.createElement("div"); v.className = "value num"; v.textContent = value;
      tile.appendChild(l); tile.appendChild(v);
      el.appendChild(tile);
    });
  }

  function renderTable(rows) {
    const thead = document.getElementById("ktb-thead");
    const tbody = document.getElementById("ktb-tbody");
    const foot = document.getElementById("ktb-table-foot");
    thead.textContent = ""; tbody.textContent = ""; foot.textContent = "";
    const cols = [tt("thDate"), tt("thClass"), tt("thMin"), tt("thMax"), tt("thAvg"), tt("thQty"), tt("thCount")];
    cols.forEach(c => { const th = document.createElement("th"); th.textContent = c; thead.appendChild(th); });

    const sorted = [...rows].sort((a, b) => b.trade_date.localeCompare(a.trade_date) || (a.sinif_adi || "").localeCompare(b.sinif_adi || "", "tr"));
    const info = paginateRows(sorted, tablePage, rowLimit);
    tablePage = info.page;
    info.slice.forEach(r => {
      const tr = document.createElement("tr");
      const cells = [
        fmtDateFull(r.trade_date), r.sinif_adi || "—",
        fmtPriceTon(r.min_fiyat != null ? r.min_fiyat * 1000 : null),
        fmtPriceTon(r.max_fiyat != null ? r.max_fiyat * 1000 : null),
        fmtPriceTon(r.ort_fiyat != null ? r.ort_fiyat * 1000 : null),
        fmtTon((r.miktar || 0) / 1000), String(r.islem_sayisi ?? "—"),
      ];
      cells.forEach(c => { const td = document.createElement("td"); td.textContent = c; tr.appendChild(td); });
      tbody.appendChild(tr);
    });
    updatePagerUI("ktb", info);
  }

  function exportKtbCsv(rows) {
    const cols = ["trade_date", "grup_kodu", "grup_adi", "sinif_adi", "min_fiyat", "ort_fiyat", "max_fiyat", "miktar", "islem_sayisi"];
    const esc = v => {
      const s = v == null ? "" : String(v);
      return /[",\n;]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const lines = [cols.join(";")].concat(rows.map(r => cols.map(c => esc(r[c])).join(";")));
    const blob = new Blob(["﻿" + lines.join("\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "ktb-bulten-" + new Date().toISOString().slice(0, 10) + ".csv";
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function renderAll() {
    tablePage = 0; // filtre değişince sayfa 1'e dönülür — eski sayfa artık anlamsız
    const rows = currentRows();
    const series = dailyWeightedSeries(rows);
    const classSuffix = state.classes.size ? " (" + [...state.classes].sort((a, b) => a.localeCompare(b, "tr")).join(", ") + ")" : "";
    document.getElementById("ktb-chart-title").textContent = tt("chartTitlePrefix") + " — " + translateProduct(state.product || "") + classSuffix;
    renderPriceLegend();
    drawPriceChart(series);
    drawTonnageChart(series);
    renderKpis(rows, series);
    renderTable(rows);
  }

  function buildDateControls() {
    const startInput = document.getElementById("ktb-date-start");
    const endInput = document.getElementById("ktb-date-end");
    if (!allRows.length) return;
    const allDates = allRows.map(r => r.trade_date).sort();
    const minDate = allDates[0], maxDate = allDates[allDates.length - 1];
    startInput.min = minDate; startInput.max = maxDate;
    endInput.min = minDate; endInput.max = maxDate;
    startInput.value = minDate; endInput.value = maxDate;

    function setActivePreset(btn) {
      document.querySelectorAll("#ktb-period-presets .seg").forEach(b => b.classList.toggle("active", b === btn));
    }

    function applyPreset(preset) {
      if (preset === "all") {
        state.dateStart = null; state.dateEnd = null;
        startInput.value = minDate; endInput.value = maxDate;
      } else {
        const end = new Date(maxDate + "T00:00:00");
        const start = new Date(end);
        start.setDate(start.getDate() - Number(preset) + 1);
        const startIso = start.toISOString().slice(0, 10);
        state.dateStart = startIso < minDate ? minDate : startIso;
        state.dateEnd = maxDate;
        startInput.value = state.dateStart; endInput.value = state.dateEnd;
      }
      renderAll();
    }

    document.querySelectorAll("#ktb-period-presets .seg").forEach(btn => {
      btn.addEventListener("click", () => { setActivePreset(btn); applyPreset(btn.dataset.preset); });
    });
    startInput.addEventListener("change", () => {
      state.dateStart = startInput.value || null;
      setActivePreset(null);
      renderAll();
    });
    endInput.addEventListener("change", () => {
      state.dateEnd = endInput.value || null;
      setActivePreset(null);
      renderAll();
    });

    // Varsayılan "Son 90 Gün" — bkz. exchange-summary'deki aynı değişikliğin notu.
    setActivePreset(document.querySelector('#ktb-period-presets .seg[data-preset="90"]'));
    applyPreset("90");
  }

  function buildProductControls() {
    const wrap = document.getElementById("ktb-product");
    wrap.textContent = "";
    const products = [...new Set(allRows.map(r => r.grup_adi))].sort((a, b) => a.localeCompare(b, "tr"));
    if (!state.product || !products.includes(state.product)) {
      state.product = products.includes(DEFAULT_PRODUCT) ? DEFAULT_PRODUCT : (products[0] || null);
    }
    products.forEach(p => {
      const btn = document.createElement("button");
      btn.className = "chip" + (p === state.product ? " active" : "");
      btn.type = "button"; btn.textContent = translateProduct(p);
      btn.addEventListener("click", () => {
        state.product = p;
        state.classes.clear();
        wrap.querySelectorAll(".chip").forEach(b => b.classList.toggle("active", b === btn));
        buildClassControls();
        buildDateControls();
        renderAll();
      });
      wrap.appendChild(btn);
    });
  }

  // Seçili grubun sınıfları (çeşitleri): "Tümü" + her sınıf için çoklu
  // seçimli çip. Hepsi tek tek seçilirse "Tümü"ne dönülür.
  function buildClassControls() {
    const wrap = document.getElementById("ktb-class");
    wrap.textContent = "";
    const classes = [...new Set(allRows.filter(r => r.grup_adi === state.product).map(r => r.sinif_adi).filter(Boolean))]
      .sort((a, b) => a.localeCompare(b, "tr"));
    for (const c of [...state.classes]) if (!classes.includes(c)) state.classes.delete(c);
    const addChip = (label, active, onClick) => {
      const btn = document.createElement("button");
      btn.className = "chip" + (active ? " active" : "");
      btn.type = "button";
      btn.setAttribute("aria-pressed", String(active));
      btn.textContent = label;
      btn.addEventListener("click", onClick);
      wrap.appendChild(btn);
    };
    addChip(tt("classAll"), state.classes.size === 0, () => {
      state.classes.clear();
      buildClassControls();
      renderAll();
    });
    classes.forEach(c => addChip(c, state.classes.has(c), () => {
      if (state.classes.has(c)) state.classes.delete(c); else state.classes.add(c);
      if (state.classes.size === classes.length) state.classes.clear();
      buildClassControls();
      renderAll();
    }));
  }

  function updateAsofBadge() {
    const badge = document.getElementById("ktb-asof-badge");
    badge.textContent = allRows.length
      ? tt("asofPrefix") + fmtDateFull(allRows.reduce((max, r) => (r.trade_date > max ? r.trade_date : max), allRows[0].trade_date))
      : tt("asofNoData");
  }

  // Dil değişince sabit arayüz metinlerinin tamamı yeniden yazılır + ürün
  // çipleri/grafik/tablo (ürün grubu adları ve rozet dahil) yeniden render
  // edilir — state.product/filtreler Türkçe ham değerde kalır, sadece
  // GÖRÜNÜM çevriliyor.
  function applyLanguage(newLang) {
    lang = newLang;
    // Sayfanın kökü <html lang="tr">: CSS text-transform:uppercase (filtre
    // etiketleri, tablo başlıkları) bunu kullanıp İngilizce/Rusça metni bile
    // Türkçe büyük harf kurallarıyla çeviriyor ("HIGHEST" -> "HİGHEST" gibi,
    // noktalı İ) — KTB bölümünün kendi lang attribute'unu geçersiz kılmak bu
    // alt ağaçta doğru (locale'e uygun) büyütmeyi geri getiriyor.
    document.getElementById("ktb-section").setAttribute("lang", lang);
    document.getElementById("ktb-banner-strong").textContent = tt("bannerStrong");
    document.getElementById("ktb-banner-body").textContent = tt("bannerBody");
    document.getElementById("ktb-label-product").textContent = tt("productGroupLabel");
    document.getElementById("ktb-label-class").textContent = tt("classLabel");
    document.getElementById("ktb-label-daterange").textContent = tt("dateRangeLabel");
    document.getElementById("ktb-label-quickselect").textContent = tt("quickSelectLabel");
    document.querySelector('#ktb-period-presets .seg[data-preset="30"]').textContent = tt("preset30");
    document.querySelector('#ktb-period-presets .seg[data-preset="90"]').textContent = tt("preset90");
    document.querySelector('#ktb-period-presets .seg[data-preset="all"]').textContent = tt("presetAll");
    document.getElementById("ktb-tonnage-title").textContent = tt("tonnageChartTitle");
    document.getElementById("ktb-table-title").textContent = tt("tableTitle");
    document.getElementById("ktb-export-btn").textContent = tt("exportBtn");
    document.getElementById("ktb-page-prev").title = tt("prevPageTitle");
    document.getElementById("ktb-page-next").title = tt("nextPageTitle");
    updateAsofBadge();
    if (allRows.length) {
      buildProductControls();
      buildClassControls();
      renderAll();
    }
  }

  window.__registerI18nPanel(applyLanguage);

  let loaded = false;
  window.__ktbTab = {
    onActivate() {
      if (loaded) return;
      loaded = true;
      fetchKtbRows()
        .then(rows => {
          window.__updateStatusFromCache("ktb");
          allRows = rows;
          updateAsofBadge();
          buildProductControls();
          buildClassControls();
          buildDateControls();
          renderAll();
        })
        .catch(err => {
          console.error(err);
          loaded = false; // sekmeye tekrar gelinince yeniden denensin
          document.getElementById("ktb-asof-badge").textContent = tt("asofError");
        });
    },
  };

  document.getElementById("ktb-row-limit").querySelectorAll(".seg").forEach(btn => {
    btn.addEventListener("click", () => {
      rowLimit = Number(btn.dataset.limit);
      tablePage = 0;
      document.getElementById("ktb-row-limit").querySelectorAll(".seg").forEach(b => b.classList.toggle("active", b === btn));
      renderTable(currentRows());
    });
  });
  document.getElementById("ktb-page-prev").addEventListener("click", () => {
    tablePage -= 1;
    renderTable(currentRows());
  });
  document.getElementById("ktb-page-next").addEventListener("click", () => {
    tablePage += 1;
    renderTable(currentRows());
  });

  document.getElementById("ktb-export-btn").addEventListener("click", () => {
    const rows = currentRows();
    if (!rows.length) return;
    exportKtbCsv(rows);
  });
})();

// ---------------------------------------------------------------------------
// ABD İhracat Satışları (USDA ESR) sekmesi — TÜİK'ten (Türkiye'nin gerçek
// gümrük verisi) ve WASDE'den (tahmin) ayrı, üçüncü bir kaynak: ABD'li
// ihracatçıların haftalık bildirdiği GERÇEK satış sözleşmeleri. Türkiye'ye
// özgü değil (ABD'nin dünya geneline sattığı), ama "Türkiye" tek tıkla
// seçilebilen bir alıcı ülke olarak bu dashboard'da öne çıkarılıyor.
(function () {
  "use strict";

  const cfg = window.TUIK_DASHBOARD_CONFIG;
  const COMMODITIES = [
    { code: 401, label: "Mısır" },
    { code: 801, label: "Soya Fasulyesi" },
    { code: 901, label: "Soya Küspesi" },
    { code: 902, label: "Soya Yağı" },
    { code: 1110, label: "Ayçiçek Yağı" },
  ];
  // USDA ESR ülke listesindeki Türkiye kodu — metinden pozisyonel olarak
  // çıkarılan bir etiket değil, API'nin kendi kararlı sayısal kimliği
  // (GTİP kodu gibi), bu yüzden burada sabit tutmak güvenli.
  const TURKEY_COUNTRY_CODE = 4890;
  const UNKNOWN_COUNTRY_CODE = 9990;
  const CHART_W = 640, CHART_H = 190, PADL = 64, PADR = 16, PADT = 10, PADB = 24;

  function fmtTon(v) {
    if (v == null || isNaN(v)) return "—";
    const a = Math.abs(v);
    if (a >= 1e6) return (v / 1e6).toFixed(2) + "M ton";
    if (a >= 1e3) return (v / 1e3).toFixed(1) + "K ton";
    return (Math.round(v) || 0) + " ton";
  }

  function fmtDateShort(isoDate) {
    const d = new Date(isoDate + "T00:00:00");
    return d.toLocaleDateString("tr-TR", { day: "2-digit", month: "short" });
  }

  function fmtDateFull(isoDate) {
    const d = new Date(isoDate + "T00:00:00");
    return d.toLocaleDateString("tr-TR", { day: "numeric", month: "long", year: "numeric" });
  }

  const CACHE_TTL_MS = 30 * 60 * 1000; // 30 dk — ESR haftada bir güncelleniyor, ~4-5 sayfalık en ağır çekim

  async function fetchEsrRows() {
    const cached = window.__supaCache.get("esr", CACHE_TTL_MS);
    if (cached) return cached;

    const headers = { apikey: cfg.SUPABASE_ANON_KEY, Authorization: `Bearer ${cfg.SUPABASE_ANON_KEY}` };
    // Sayfalar PARALEL çekiliyor (fetchAllPagesParallel) — önceden 1000'erlik
    // sayfalar art arda bekleniyordu; TÜİK'in ~35 bin satırı bu yüzden
    // 10-25 sn sürüyordu (canlıda ölçüldü).
    const rows = await fetchAllPagesParallel(
      `${cfg.SUPABASE_URL}/rest/v1/export_sales_stats?select=week_ending,commodity_code,commodity_name_tr,marketing_year,country_code,country_name,weekly_exports_ton,accumulated_exports_ton,outstanding_sales_ton,gross_new_sales_ton,current_my_net_sales_ton,current_my_total_commitment_ton,next_my_outstanding_sales_ton,next_my_net_sales_ton&order=week_ending.asc,id.asc`,
      headers
    );
    window.__supaCache.set("esr", rows);
    return rows;
  }

  // ---------- tooltip (diğer panellerle aynı görünüm, her panel kendi kopyasını taşır) ----------
  function makeTooltip() {
    let el = document.querySelector(".tooltip");
    if (!el) { el = document.createElement("div"); el.className = "tooltip"; document.body.appendChild(el); }
    return el;
  }
  function showTooltip(evt, node) {
    const tip = makeTooltip();
    tip.textContent = ""; tip.appendChild(node);
    tip.style.opacity = "1";
    let x = evt.clientX + 14, y = evt.clientY + 14;
    tip.style.left = x + "px"; tip.style.top = y + "px";
    const rect = tip.getBoundingClientRect();
    if (rect.right > window.innerWidth) tip.style.left = (evt.clientX - rect.width - 14) + "px";
    if (rect.bottom > window.innerHeight) tip.style.top = (evt.clientY - rect.height - 14) + "px";
  }
  function hideTooltip() { const t = document.querySelector(".tooltip"); if (t) t.style.opacity = "0"; }

  function exportEsrCsv(rows, commodityLabel, buyerLabel) {
    const cols = [
      ["week_ending", "Hafta"], ["weekly_exports_ton", "Haftalık Sevkiyat (ton)"],
      ["accumulated_exports_ton", "Toplam Sevkiyat (ton)"], ["outstanding_sales_ton", "Bekleyen Satış (ton)"],
      ["gross_new_sales_ton", "Brüt Yeni Satış (ton)"], ["current_my_net_sales_ton", "Net Satış (ton)"],
      ["current_my_total_commitment_ton", "Toplam Taahhüt (ton)"],
      ["next_my_outstanding_sales_ton", "Gelecek PY Bekleyen Satış (ton)"], ["next_my_net_sales_ton", "Gelecek PY Net Satış (ton)"],
    ];
    const esc = v => {
      const s = v == null ? "" : String(v);
      return /[",\n;]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const lines = [cols.map(c => c[1]).join(";")].concat(rows.map(r => cols.map(c => esc(r[c[0]])).join(";")));
    const blob = new Blob(["﻿" + lines.join("\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "ihracat-satislari-" + commodityLabel + "-" + buyerLabel + "-" + new Date().toISOString().slice(0, 10) + ".csv";
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function drawEsrChart(rows) {
    const svg = document.getElementById("esr-chart");
    const legend = document.getElementById("esr-legend");
    svg.textContent = "";
    legend.textContent = "";
    svg.setAttribute("viewBox", "0 0 " + CHART_W + " " + CHART_H);
    if (!rows.length) {
      const t = document.createElementNS("http://www.w3.org/2000/svg", "text");
      t.setAttribute("x", PADL); t.setAttribute("y", CHART_H / 2); t.setAttribute("class", "axis-label");
      t.textContent = "Bu kombinasyon için veri yok.";
      svg.appendChild(t);
      return;
    }

    const series = [
      { key: "accumulated_exports_ton", label: "Toplam Sevkiyat", color: "var(--series-export)" },
      { key: "outstanding_sales_ton", label: "Bekleyen Satış", color: "var(--series-import)" },
    ];
    series.forEach(s => {
      const key = document.createElement("span"); key.className = "key";
      const sw = document.createElement("span"); sw.className = "swatch-line"; sw.style.background = s.color;
      key.appendChild(sw); key.appendChild(document.createTextNode(s.label));
      legend.appendChild(key);
    });

    const xStep = rows.length > 1 ? (CHART_W - PADL - PADR) / (rows.length - 1) : 0;
    const xScale = i => rows.length > 1 ? PADL + i * xStep : (PADL + (CHART_W - PADR)) / 2;
    const maxVal = Math.max(1, ...series.flatMap(s => rows.map(r => r[s.key] || 0)));
    const yScale = v => CHART_H - PADB - (v / maxVal) * (CHART_H - PADB - PADT);

    for (let g = 0; g <= 3; g++) {
      const y = PADT + (g * (CHART_H - PADB - PADT)) / 3;
      const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
      line.setAttribute("class", "gridline");
      line.setAttribute("x1", PADL); line.setAttribute("x2", CHART_W - PADR);
      line.setAttribute("y1", y); line.setAttribute("y2", y);
      svg.appendChild(line);
      const t = document.createElementNS("http://www.w3.org/2000/svg", "text");
      t.setAttribute("x", PADL - 8); t.setAttribute("y", y + 3);
      t.setAttribute("text-anchor", "end"); t.setAttribute("class", "axis-label");
      t.textContent = fmtTon(maxVal - (g * maxVal) / 3);
      svg.appendChild(t);
    }

    const minLabelGap = 50;
    const tickEvery = Math.max(1, Math.ceil(minLabelGap / Math.max(xStep, 1)));
    rows.forEach((r, i) => {
      const isLast = i === rows.length - 1;
      if (i % tickEvery !== 0 && !isLast) return;
      if (isLast && rows.length > 1 && (rows.length - 1) % tickEvery !== 0) {
        const prevShown = Math.floor((rows.length - 1) / tickEvery) * tickEvery;
        if ((rows.length - 1 - prevShown) * xStep < minLabelGap) return;
      }
      const t = document.createElementNS("http://www.w3.org/2000/svg", "text");
      t.setAttribute("x", xScale(i)); t.setAttribute("y", CHART_H - 6);
      t.setAttribute("text-anchor", "middle"); t.setAttribute("class", "axis-label");
      t.textContent = fmtDateShort(r.week_ending);
      svg.appendChild(t);
    });

    const hoverLine = document.createElementNS("http://www.w3.org/2000/svg", "line");
    hoverLine.setAttribute("class", "baseline");
    hoverLine.setAttribute("y1", PADT); hoverLine.setAttribute("y2", CHART_H - PADB);
    hoverLine.style.opacity = "0";
    svg.appendChild(hoverLine);

    series.forEach(s => {
      const pts = rows.map((r, i) => [xScale(i), yScale(r[s.key] || 0)]);
      if (pts.length === 1) {
        const dot = document.createElementNS("http://www.w3.org/2000/svg", "circle");
        dot.setAttribute("cx", pts[0][0]); dot.setAttribute("cy", pts[0][1]); dot.setAttribute("r", "4");
        dot.setAttribute("fill", s.color);
        svg.appendChild(dot);
        return;
      }
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute("d", pts.map((p, i) => (i === 0 ? "M" : "L") + p[0] + "," + p[1]).join(" "));
      path.setAttribute("stroke", s.color); path.setAttribute("stroke-width", "2");
      path.setAttribute("fill", "none"); path.setAttribute("stroke-linejoin", "round"); path.setAttribute("stroke-linecap", "round");
      svg.appendChild(path);
    });

    const hitLayer = document.createElementNS("http://www.w3.org/2000/svg", "g");
    rows.forEach((r, i) => {
      const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
      const hitW = Math.max(xStep, 6);
      rect.setAttribute("x", xScale(i) - hitW / 2); rect.setAttribute("y", PADT);
      rect.setAttribute("width", hitW); rect.setAttribute("height", CHART_H - PADB - PADT);
      rect.setAttribute("fill", "transparent"); rect.style.cursor = "pointer"; rect.tabIndex = 0;
      const showFn = evt => {
        hoverLine.setAttribute("x1", xScale(i)); hoverLine.setAttribute("x2", xScale(i));
        hoverLine.style.opacity = "1";
        const wrap = document.createElement("div");
        const ttl = document.createElement("div"); ttl.className = "ttl"; ttl.textContent = fmtDateFull(r.week_ending);
        wrap.appendChild(ttl);
        series.forEach(s => {
          const row = document.createElement("div"); row.className = "row";
          const kl = document.createElement("span"); kl.className = "key-line"; kl.style.background = s.color;
          const v = document.createElement("span"); v.className = "val"; v.textContent = fmtTon(r[s.key]);
          row.appendChild(kl); row.appendChild(v); row.appendChild(document.createTextNode(" " + s.label));
          wrap.appendChild(row);
        });
        showTooltip(evt, wrap);
      };
      rect.addEventListener("pointermove", showFn);
      rect.addEventListener("focus", showFn);
      rect.addEventListener("pointerleave", () => { hoverLine.style.opacity = "0"; hideTooltip(); });
      rect.addEventListener("blur", () => { hoverLine.style.opacity = "0"; hideTooltip(); });
      hitLayer.appendChild(rect);
    });
    svg.appendChild(hitLayer);
  }

  function init(allRows) {
    if (!allRows.length) {
      document.getElementById("esr-release-badge").textContent = "Henüz veri yok";
      document.getElementById("esr-table-title").textContent = "Haftalık detay — henüz veri yüklenmedi";
      return;
    }

    const latestWeek = allRows.reduce((max, r) => (r.week_ending > max ? r.week_ending : max), allRows[0].week_ending);
    document.getElementById("esr-release-badge").textContent = "Veri " + fmtDateFull(latestWeek) + " haftasına kadar güncel";

    const state = { commodity: 401, countryMode: "world", customCountry: null };
    let currentSeriesRows = [];

    function currentCommodityRows() {
      return allRows.filter(r => r.commodity_code === state.commodity);
    }

    // Dünya toplamı: aynı hafta için tüm ülkelerin satırlarını toplar.
    // UNKNOWN (USDA'nın alıcı ülkeyi bildirmediği satışlar) dahil — bu
    // ABD'nin kendi resmi toplamının bir parçası, dışarıda bırakmak
    // "toplam sevkiyat" rakamını gerçek resmi toplamdan düşük gösterirdi.
    function aggregateByWeek(rows) {
      const map = new Map();
      const keys = [
        "weekly_exports_ton", "accumulated_exports_ton", "outstanding_sales_ton", "gross_new_sales_ton",
        "current_my_net_sales_ton", "current_my_total_commitment_ton", "next_my_outstanding_sales_ton", "next_my_net_sales_ton",
      ];
      rows.forEach(r => {
        let cur = map.get(r.week_ending);
        if (!cur) { cur = { week_ending: r.week_ending }; keys.forEach(k => { cur[k] = 0; }); map.set(r.week_ending, cur); }
        keys.forEach(k => { cur[k] += r[k] || 0; });
      });
      return [...map.values()].sort((a, b) => a.week_ending.localeCompare(b.week_ending));
    }

    function currentSeries() {
      const rows = currentCommodityRows();
      if (state.countryMode === "turkey") {
        return { rows: rows.filter(r => r.country_code === TURKEY_COUNTRY_CODE).sort((a, b) => a.week_ending.localeCompare(b.week_ending)), label: "Türkiye" };
      }
      if (state.countryMode === "custom" && state.customCountry) {
        return { rows: rows.filter(r => r.country_code === state.customCountry.code).sort((a, b) => a.week_ending.localeCompare(b.week_ending)), label: state.customCountry.name };
      }
      return { rows: aggregateByWeek(rows), label: "Dünya Toplamı" };
    }

    function topBuyers(rows) {
      const latestByCountry = new Map();
      rows.forEach(r => {
        if (r.country_code === UNKNOWN_COUNTRY_CODE) return;
        const cur = latestByCountry.get(r.country_code);
        if (!cur || r.week_ending > cur.week_ending) latestByCountry.set(r.country_code, r);
      });
      return [...latestByCountry.values()].sort((a, b) => b.accumulated_exports_ton - a.accumulated_exports_ton).slice(0, 8);
    }

    function buildCommodityControls() {
      const wrap = document.getElementById("esr-commodity");
      wrap.textContent = "";
      COMMODITIES.forEach(c => {
        const btn = document.createElement("button");
        btn.className = "seg" + (state.commodity === c.code ? " active" : "");
        btn.type = "button";
        btn.textContent = c.label;
        btn.addEventListener("click", () => {
          state.commodity = c.code;
          wrap.querySelectorAll(".seg").forEach(b => b.classList.toggle("active", b === btn));
          renderAll();
        });
        wrap.appendChild(btn);
      });
    }

    function setCountryMode(mode, custom) {
      state.countryMode = mode;
      state.customCountry = custom || null;
      document.querySelectorAll("#esr-country-mode .seg").forEach(b => b.classList.toggle("active", mode !== "custom" && b.dataset.value === mode));
      renderAll();
    }

    function buildCountryModeControls() {
      document.querySelectorAll("#esr-country-mode .seg").forEach(btn => {
        btn.addEventListener("click", () => setCountryMode(btn.dataset.value));
      });
    }

    function buildCountrySearch() {
      const input = document.getElementById("esr-country-search");
      const box = document.getElementById("esr-country-suggestions");
      function closeBox() { box.classList.remove("open"); box.textContent = ""; }
      function renderSuggestions() {
        const q = input.value.trim().toLowerCase();
        if (!q) { closeBox(); return; }
        const names = new Map();
        currentCommodityRows().forEach(r => {
          if (r.country_code !== UNKNOWN_COUNTRY_CODE && !names.has(r.country_code)) names.set(r.country_code, r.country_name);
        });
        const matches = [...names.entries()].filter(([, name]) => name.toLowerCase().includes(q)).slice(0, 8);
        box.textContent = "";
        if (!matches.length) {
          const empty = document.createElement("div"); empty.className = "empty"; empty.textContent = "Sonuç yok";
          box.appendChild(empty);
        } else {
          matches.forEach(([code, name]) => {
            const btn = document.createElement("button");
            btn.type = "button"; btn.textContent = name;
            btn.addEventListener("mousedown", evt => { evt.preventDefault(); input.value = ""; closeBox(); setCountryMode("custom", { code, name }); });
            box.appendChild(btn);
          });
        }
        box.classList.add("open");
      }
      input.addEventListener("input", renderSuggestions);
      input.addEventListener("focus", () => { if (input.value.trim()) renderSuggestions(); });
      input.addEventListener("blur", () => setTimeout(closeBox, 120));
    }

    function renderTopBuyers() {
      const wrap = document.getElementById("esr-top-buyers");
      wrap.textContent = "";
      topBuyers(currentCommodityRows()).forEach(b => {
        const chip = document.createElement("button");
        chip.type = "button";
        const isActive = state.countryMode === "custom" && state.customCountry && state.customCountry.code === b.country_code;
        chip.className = "chip" + (isActive ? " active" : "");
        chip.textContent = b.country_name;
        chip.addEventListener("click", () => setCountryMode("custom", { code: b.country_code, name: b.country_name }));
        wrap.appendChild(chip);
      });
    }

    function renderKpis(series) {
      const wrap = document.getElementById("esr-kpi-row");
      wrap.textContent = "";
      const last = series.rows[series.rows.length - 1];
      if (!last) {
        const p = document.createElement("p"); p.style.color = "var(--text-muted)"; p.style.fontSize = "13px";
        p.textContent = "Bu kombinasyon için veri yok.";
        wrap.appendChild(p);
        return;
      }
      [
        ["Toplam Sevkiyat (PY başından)", last.accumulated_exports_ton],
        ["Bekleyen Satış (Sevk Edilmemiş)", last.outstanding_sales_ton],
        ["Bu Hafta Net Satış", last.current_my_net_sales_ton],
        ["Toplam Taahhüt", last.current_my_total_commitment_ton],
        ["Gelecek PY Bekleyen Satış", last.next_my_outstanding_sales_ton],
      ].forEach(([label, value]) => {
        const tile = document.createElement("div"); tile.className = "stat-tile";
        const l = document.createElement("div"); l.className = "label"; l.textContent = label;
        const v = document.createElement("div"); v.className = "value num"; v.textContent = fmtTon(value);
        tile.appendChild(l); tile.appendChild(v);
        wrap.appendChild(tile);
      });
    }

    function renderTable(rows) {
      const thead = document.getElementById("esr-thead");
      const tbody = document.getElementById("esr-tbody");
      thead.textContent = ""; tbody.textContent = "";
      const cols = [
        ["Hafta", r => fmtDateFull(r.week_ending), false],
        ["Haftalık Sevkiyat", r => fmtTon(r.weekly_exports_ton), true],
        ["Toplam Sevkiyat", r => fmtTon(r.accumulated_exports_ton), true],
        ["Bekleyen Satış", r => fmtTon(r.outstanding_sales_ton), true],
        ["Net Satış", r => fmtTon(r.current_my_net_sales_ton), true],
        ["Toplam Taahhüt", r => fmtTon(r.current_my_total_commitment_ton), true],
      ];
      cols.forEach(([label, , isNum]) => {
        const th = document.createElement("th"); th.textContent = label;
        if (isNum) th.classList.add("num-col");
        thead.appendChild(th);
      });
      if (!rows.length) {
        const tr = document.createElement("tr");
        const td = document.createElement("td"); td.colSpan = cols.length; td.textContent = "Bu kombinasyon için veri yok.";
        tr.appendChild(td); tbody.appendChild(tr);
        return;
      }
      [...rows].reverse().forEach(r => {
        const tr = document.createElement("tr");
        cols.forEach(([, get, isNum]) => {
          const td = document.createElement("td");
          if (isNum) td.classList.add("num-col", "num");
          td.textContent = get(r);
          tr.appendChild(td);
        });
        tbody.appendChild(tr);
      });
    }

    function renderAll() {
      const series = currentSeries();
      currentSeriesRows = series.rows;
      const commodityLabel = COMMODITIES.find(c => c.code === state.commodity).label;
      document.getElementById("esr-chart-title").textContent = "Haftalık eğilim — " + commodityLabel + " · " + series.label;
      document.getElementById("esr-table-title").textContent = "Haftalık detay — " + commodityLabel + " · " + series.label;
      renderKpis(series);
      drawEsrChart(series.rows);
      renderTable(series.rows);
      renderTopBuyers();
    }

    document.getElementById("esr-export-btn").addEventListener("click", () => {
      if (!currentSeriesRows.length) return;
      const commodityLabel = COMMODITIES.find(c => c.code === state.commodity).label;
      const buyerLabel = state.countryMode === "turkey" ? "Turkiye" : state.countryMode === "custom" && state.customCountry ? state.customCountry.name.trim() : "Dunya";
      exportEsrCsv(currentSeriesRows, commodityLabel, buyerLabel);
    });

    buildCommodityControls();
    buildCountryModeControls();
    buildCountrySearch();
    renderAll();
  }

  let loaded = false;
  window.__tabManager.register("tab-esr", "esr-panel", () => {
    window.__updateStatusFromCache("esr");
    if (loaded) return;
    loaded = true;
    fetchEsrRows()
      .then(rows => { window.__updateStatusFromCache("esr"); init(rows); })
      .catch(err => {
        console.error(err);
        loaded = false; // sekmeye tekrar gelinince yeniden denensin
        document.getElementById("esr-release-badge").textContent = "Veri çekilemedi";
        document.getElementById("esr-table-title").textContent = "Haftalık detay yüklenemedi — Supabase bağlantısını kontrol edin";
      });
  });
})();

// ---------------------------------------------------------------------------
// Tüm panel IIFE'leri yukarıda çalışıp window.__registerI18nPanel ile
// kaydoldu — şimdi (varsa) kaydedilmiş dil tercihini tek seferde yayınlıyoruz.
// Henüz veri çekmemiş paneller sadece sabit metinlerini günceller; veri
// çekmiş olanlar tam yeniden render olur.
(function () {
  let initialLang = "tr";
  try { initialLang = localStorage.getItem("tuik-dash-lang") || "tr"; } catch (e) { /* yoksay */ }
  window.__setAppLang(initialLang);
})();
