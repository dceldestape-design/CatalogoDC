/**
 * ==========================================================================
 * DC EL DESTAPE - CATÁLOGO DIGITAL PÚBLICO
 * ==========================================================================
 * Sincroniza SIEMPRE al abrir el enlace desde un Google Sheets dedicado
 * exclusivamente al catálogo público (productos, precio de venta e imagen).
 * Envía el carrito directamente por WhatsApp al número configurado en la app.
 */

// URL fija del Google Apps Script exclusivo del Catálogo Público
const DEFAULT_CATALOGO_API_URL = "https://script.google.com/macros/s/AKfycbwGW3hTeY0Sc7xo_lO99x6C3XJX_doOD7m1-n375kFS6WTqj2I_SG9J6i-_4v0r9eZu/exec";

const IMAGE_CACHE_NAME = "catalogo-dc-fotos-v1";
const VENTANA_NUEVA_VISITA_MS = 5 * 60 * 1000; // 5 minutos para no contar recargas o rebúsquedas como visitas nuevas

const STORAGE_KEYS = {
  API_URL: "dc_catalogo_api_url",
  CART: "dc_catalogo_carrito_v1",
  WA_OVERRIDE: "dc_catalogo_wa_override",
  PRODUCTOS_CACHE: "dc_catalogo_productos_cache_v1",
  CONFIG_CACHE: "dc_catalogo_config_cache_v1",
  ULTIMA_SYNC: "dc_catalogo_ultima_sync_ts",
  VISITOR_ID: "dc_cat_vid_v1",
  ULTIMA_VISITA_TS: "dc_cat_ultima_visita_ts",
  CONSULTAS_5M: "dc_cat_consultas_5m_v1",
  TUTORIAL_VISTO: "dc_cat_tutorial_visto_v1",
  REBAJA_HISTORIAL: "dc_cat_rebaja_hist_v1"
};

const MAX_VISTAS_REBAJA_POR_DIA = 2;
const MAX_VISTAS_REBAJA_POR_USUARIO = 8;
const MAX_DIAS_CAMPANA_REBAJA_DEFAULT = 4;
let tutorialPendienteEnEstaApertura = false;
let rebajaActivaModalActual = null;

const fmtCRC = (n) =>
  new Intl.NumberFormat("es-CR", {
    style: "currency",
    currency: "CRC",
    maximumFractionDigits: 0
  }).format(Number.isFinite(Number(n)) ? Number(n) : 0);

const fmtUSD = (n) =>
  new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD"
  }).format(Number.isFinite(Number(n)) ? Number(n) : 0);

let catState = {
  apiUrl: "",
  productos: [],
  busqueda: "",
  carrito: {}, // Mapa { [codigo]: { codigo, nombre, precioVentaCRC, precioVentaUSD, imagenUrl, cantidad } }
  config: {
    nombreNegocio: "DC El Destape",
    whatsappNegocio: "+506 8992-7936",
    codigoReciente: "",
    codigoMasVendido: "",
    codigoMayorStock: "",
    codigoMasConsultado: "",
    topConsultados: [],
    rebajaActiva: null
  },
  bannerCentroCodigo: "", // Se elige al azar al cargar para cambiar en cada apertura sin parpadear al tocar + / -
  cargando: false,
  visitorId: "",
  visitaRegistradaEnSesion: false,
  consultasEnviadas: {}
};

// ==========================================================================
// INICIALIZACIÓN (CACHÉ INSTANTÁNEO + SINCRONIZACIÓN SILENCIOSA EN 2DO PLANO)
// ==========================================================================
document.addEventListener("DOMContentLoaded", () => {
  inicializarParametrosYEstado();
  const tieneCacheLocal = cargarCatalogoDesdeCacheLocal();
  inicializarIconos();
  renderizarCarritoUI();

  if ("serviceWorker" in navigator && (window.location.protocol === "https:" || window.location.protocol === "http:")) {
    navigator.serviceWorker.register("./sw.js").then((reg) => reg.update()).catch(() => {});
  }

  if (tieneCacheLocal) {
    // Ya pintamos todo de inmediato desde caché local (sin esperar internet)
    aplicarBrandingHeader();
    sincronizarPreciosEnCarrito();
    renderizarCatalogo();
    actualizarSubtituloCache();

    // Pre-cargar fotos faltantes en segundo plano si hay red
    if (navigator.onLine) {
      setTimeout(() => precargarFotosEnSegundoPlano(catState.productos), 1200);
    }
  }

  // Sincronizar en segundo plano (sin bloquear ni saltar la pantalla) si hay URL e internet
  if (catState.apiUrl) {
    let yaVioTutorial = false;
    try { yaVioTutorial = localStorage.getItem(STORAGE_KEYS.TUTORIAL_VISTO) === "1"; } catch (e) {}
    tutorialPendienteEnEstaApertura = !tieneCacheLocal && !yaVioTutorial;

    if (navigator.onLine) {
      cargarCatalogoEnVivo(false);
    } else if (!tieneCacheLocal) {
      mostrarErrorSinRedSinCache();
    } else {
      setTimeout(() => intentarMostrarPopupRebajaInicial(), 550);
    }

    // Mostrar bienvenida interactiva SOLO la primera vez (cuando no hay caché local ni registro previo)
    if (tutorialPendienteEnEstaApertura) {
      setTimeout(() => abrirModalTutorial(false), 550);
    }
  } else {
    mostrarEstadoSinUrl();
  }

  // Detectores de conexión en tiempo real
  window.addEventListener("online", () => {
    if (catState.apiUrl && !catState.cargando) {
      cargarCatalogoEnVivo(false);
    }
  });

  window.addEventListener("offline", () => {
    actualizarSubtituloCache();
  });

  // Si el cliente vuelve a la pestaña del catálogo y hay internet, actualizar silenciosamente en segundo plano
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && catState.apiUrl && navigator.onLine && !catState.cargando) {
      cargarCatalogoEnVivo(false);
    }
  });
});

function inicializarParametrosYEstado() {
  const params = new URLSearchParams(window.location.search);
  const apiParam = (params.get("api") || params.get("s") || "").trim();
  const waParam = (params.get("wa") || params.get("tel") || "").trim();

  if (apiParam && apiParam.startsWith("http")) {
    catState.apiUrl = apiParam;
    try { localStorage.setItem(STORAGE_KEYS.API_URL, apiParam); } catch (e) {}
  } else if (DEFAULT_CATALOGO_API_URL && DEFAULT_CATALOGO_API_URL.startsWith("http")) {
    catState.apiUrl = DEFAULT_CATALOGO_API_URL.trim();
  } else {
    try { catState.apiUrl = (localStorage.getItem(STORAGE_KEYS.API_URL) || "").trim(); } catch (e) {}
  }

  if (waParam) {
    catState.config.whatsappNegocio = waParam;
    try { localStorage.setItem(STORAGE_KEYS.WA_OVERRIDE, waParam); } catch (e) {}
  } else {
    try {
      const savedWa = localStorage.getItem(STORAGE_KEYS.WA_OVERRIDE);
      if (savedWa) catState.config.whatsappNegocio = savedWa;
    } catch (e) {}
  }

  try {
    const savedCart = JSON.parse(localStorage.getItem(STORAGE_KEYS.CART) || "{}");
    if (savedCart && typeof savedCart === "object") {
      catState.carrito = savedCart;
    }
  } catch (e) {
    catState.carrito = {};
  }

  catState.visitorId = obtenerOCrearVisitorIdCatalogo();
}

function obtenerOCrearVisitorIdCatalogo() {
  try {
    const existing = (localStorage.getItem(STORAGE_KEYS.VISITOR_ID) || "").trim();
    if (existing) return existing;
    const nuevo = "v_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 7);
    localStorage.setItem(STORAGE_KEYS.VISITOR_ID, nuevo);
    return nuevo;
  } catch (e) {
    return "v_" + Math.random().toString(36).slice(2, 9);
  }
}

let searchTrackTimer = null;
function registrarConsultaCatalogo(tipo, codigoOTermino, nombreMostrado = "") {
  if (!catState.apiUrl || !navigator.onLine) return;
  const tipoNorm = String(tipo || "PRODUCTO").toUpperCase() === "BUSQUEDA" ? "BUSQUEDA" : "PRODUCTO";
  const claveRaw = String(codigoOTermino || "").trim();
  if (!claveRaw) return;
  const dedupKey = `${tipoNorm}:${claveRaw.toUpperCase()}`;
  if (catState.consultasEnviadas[dedupKey]) return;

  // Ventana persistente de 5 minutos para evitar duplicados tras recargas rápidas
  const ahoraMs = Date.now();
  try {
    const mapa = JSON.parse(localStorage.getItem(STORAGE_KEYS.CONSULTAS_5M) || "{}") || {};
    const ultTs = Number(mapa[dedupKey] || 0);
    if (ultTs > 0 && (ahoraMs - ultTs) < VENTANA_NUEVA_VISITA_MS) {
      catState.consultasEnviadas[dedupKey] = true;
      return;
    }
    const limpio = {};
    Object.keys(mapa).forEach((k) => {
      if ((ahoraMs - (Number(mapa[k]) || 0)) < VENTANA_NUEVA_VISITA_MS) {
        limpio[k] = mapa[k];
      }
    });
    limpio[dedupKey] = ahoraMs;
    localStorage.setItem(STORAGE_KEYS.CONSULTAS_5M, JSON.stringify(limpio));
  } catch (e) {}

  catState.consultasEnviadas[dedupKey] = true;

  try {
    const sep = catState.apiUrl.includes("?") ? "&" : "?";
    const qs = [
      `action=registrarConsulta`,
      `tipo=${encodeURIComponent(tipoNorm)}`,
      `codigo=${encodeURIComponent(claveRaw)}`,
      `nombre=${encodeURIComponent(String(nombreMostrado || claveRaw).trim())}`,
      `vid=${encodeURIComponent(catState.visitorId || obtenerOCrearVisitorIdCatalogo())}`,
      `t=${Date.now()}`
    ].join("&");
    fetch(`${catState.apiUrl}${sep}${qs}`, { cache: "no-store" }).catch(() => {});
  } catch (e) {}
}

function inicializarIconos() {
  try {
    if (window.lucide && typeof window.lucide.createIcons === "function") {
      window.lucide.createIcons();
    }
  } catch (e) {}
}

function guardarCarritoLocal() {
  try {
    localStorage.setItem(STORAGE_KEYS.CART, JSON.stringify(catState.carrito || {}));
  } catch (e) {}
}

function cargarCatalogoDesdeCacheLocal() {
  try {
    const rawProds = localStorage.getItem(STORAGE_KEYS.PRODUCTOS_CACHE);
    const rawCfg = localStorage.getItem(STORAGE_KEYS.CONFIG_CACHE);
    if (rawCfg) {
      const parsedCfg = JSON.parse(rawCfg);
      if (parsedCfg && typeof parsedCfg === "object") {
        const urlWa = new URLSearchParams(window.location.search).get("wa");
        if (parsedCfg.nombreNegocio) catState.config.nombreNegocio = parsedCfg.nombreNegocio;
        if (!urlWa && parsedCfg.whatsappNegocio) catState.config.whatsappNegocio = parsedCfg.whatsappNegocio;
        if (parsedCfg.codigoReciente) catState.config.codigoReciente = String(parsedCfg.codigoReciente).trim().toUpperCase();
        if (parsedCfg.codigoMasVendido) catState.config.codigoMasVendido = String(parsedCfg.codigoMasVendido).trim().toUpperCase();
        if (parsedCfg.codigoMayorStock) catState.config.codigoMayorStock = String(parsedCfg.codigoMayorStock).trim().toUpperCase();
        if (parsedCfg.codigoMasConsultado) catState.config.codigoMasConsultado = String(parsedCfg.codigoMasConsultado).trim().toUpperCase();
        if (Array.isArray(parsedCfg.topConsultados)) {
          catState.config.topConsultados = parsedCfg.topConsultados
            .map((c) => String(c || "").trim().toUpperCase())
            .filter(Boolean);
        }
        if (parsedCfg.rebajaActiva !== undefined) {
          catState.config.rebajaActiva = parsedCfg.rebajaActiva;
        }
      }
    }
    if (rawProds) {
      const lista = JSON.parse(rawProds);
      if (Array.isArray(lista) && lista.length > 0) {
        catState.productos = lista;
        catState.config.rebajaActiva = normalizarRebajaCatalogo(catState.config.rebajaActiva, lista);
        return true;
      }
    }
    if (catState.config.rebajaActiva) {
      catState.config.rebajaActiva = normalizarRebajaCatalogo(catState.config.rebajaActiva, []);
    }
  } catch (e) {
    console.warn("[CATALOGO CACHE] Error leyendo caché local:", e);
  }
  return false;
}

function guardarCatalogoEnCacheLocal(productos, config) {
  try {
    localStorage.setItem(STORAGE_KEYS.PRODUCTOS_CACHE, JSON.stringify(productos || []));
    localStorage.setItem(STORAGE_KEYS.CONFIG_CACHE, JSON.stringify(config || {}));
    localStorage.setItem(STORAGE_KEYS.ULTIMA_SYNC, Date.now().toString());
  } catch (e) {
    console.warn("[CATALOGO CACHE] Error guardando caché local:", e);
  }
}

function actualizarSubtituloCache() {
  const sub = document.getElementById("catSyncSubtitle");
  if (!sub) return;
  const ts = parseInt(localStorage.getItem(STORAGE_KEYS.ULTIMA_SYNC) || "0", 10);
  if (!navigator.onLine) {
    sub.textContent = catState.productos.length > 0 ? "Modo sin internet • Caché local" : "Sin conexión a internet";
    return;
  }
  if (ts > 0) {
    const hora = new Date(ts).toLocaleTimeString("es-CR", { hour: "2-digit", minute: "2-digit" });
    sub.textContent = `Actualizado • ${hora}`;
  } else {
    sub.textContent = "Catálogo oficial • En vivo";
  }
}

function mostrarErrorSinRedSinCache() {
  const loading = document.getElementById("catalogoLoading");
  const secDisp = document.getElementById("catalogoSectionDisponibles");
  const secBajo = document.getElementById("catalogoSectionBajoPedido");
  const empty = document.getElementById("catalogoEmpty");
  if (loading) loading.classList.add("hidden");
  if (secDisp) secDisp.classList.add("hidden");
  if (secBajo) secBajo.classList.add("hidden");
  if (empty) empty.classList.remove("hidden");
  document.getElementById("catalogoEmptyTitle").textContent = "Sin conexión a internet";
  document.getElementById("catalogoEmptyDesc").textContent = "Conéctate una primera vez para descargar el catálogo y las fotos en tu teléfono.";
  document.getElementById("btnAbrirConfigEmpty")?.classList.add("hidden");
  actualizarSubtituloCache();
}

// ==========================================================================
// SINCRONIZACIÓN SILENCIOSA EN SEGUNDO PLANO + PRECARGA DE FOTOS OFFLINE
// ==========================================================================
let _prefechandoFotos = false;
async function precargarFotosEnSegundoPlano(listaProductos = []) {
  if (_prefechandoFotos || !navigator.onLine || !("caches" in window)) return;
  _prefechandoFotos = true;

  try {
    const imgCache = await caches.open(IMAGE_CACHE_NAME);
    const urls = [];
    const vistos = new Set();

    listaProductos.forEach((p) => {
      const url = formatearUrlImagen(p && p.imagenUrl);
      if (url && !url.startsWith("data:") && !vistos.has(url)) {
        vistos.add(url);
        urls.push(url);
      }
    });

    // Descargar en lotes pequeños de 3 imágenes para no saturar la red ni congelar la UI
    for (let i = 0; i < urls.length; i += 3) {
      if (!navigator.onLine) break;
      const lote = urls.slice(i, i + 3);
      await Promise.allSettled(
        lote.map(async (u) => {
          const yaEsta = await imgCache.match(u, { ignoreVary: true });
          if (yaEsta) return;
          try {
            const resp = await fetch(new Request(u, { mode: "no-cors" }));
            if (resp && (resp.ok || resp.type === "opaque")) {
              await imgCache.put(u, resp);
            }
          } catch (e) {}
        })
      );
      await new Promise((r) => setTimeout(r, 120));
    }
  } catch (e) {
    console.warn("[CATALOGO FOTOS CACHE]", e);
  } finally {
    _prefechandoFotos = false;
  }
}

async function cargarCatalogoEnVivo(mostrarFeedback = false) {
  if (!catState.apiUrl) {
    mostrarEstadoSinUrl();
    return;
  }

  if (!navigator.onLine) {
    actualizarSubtituloCache();
    if (catState.productos.length === 0) {
      mostrarErrorSinRedSinCache();
    } else if (mostrarFeedback) {
      mostrarToast("Sin internet: mostrando catálogo y fotos en caché 💾", "info");
    }
    return;
  }

  catState.cargando = true;
  const icon = document.getElementById("catRefreshIcon");
  const sub = document.getElementById("catSyncSubtitle");
  const loading = document.getElementById("catalogoLoading");
  const secDisp = document.getElementById("catalogoSectionDisponibles");
  const secBajo = document.getElementById("catalogoSectionBajoPedido");
  const empty = document.getElementById("catalogoEmpty");
  const yaRenderizado = catState.productos.length > 0;

  if (icon) icon.classList.add("animate-spin");
  if (!yaRenderizado) {
    if (sub) sub.textContent = "Cargando catálogo...";
    if (loading) loading.classList.remove("hidden");
    if (secDisp) secDisp.classList.add("hidden");
    if (secBajo) secBajo.classList.add("hidden");
    if (empty) empty.classList.add("hidden");
  }

  try {
    const sep = catState.apiUrl.includes("?") ? "&" : "?";
    const ahoraMs = Date.now();
    let ultimaVisitaMs = 0;
    try {
      ultimaVisitaMs = parseInt(localStorage.getItem(STORAGE_KEYS.ULTIMA_VISITA_TS) || "0", 10) || 0;
    } catch (e) {}
    const dentroDeVentana5Min = ultimaVisitaMs > 0 && (ahoraMs - ultimaVisitaMs) < VENTANA_NUEVA_VISITA_MS;
    const contarVisitaAhora = !catState.visitaRegistradaEnSesion && !dentroDeVentana5Min;
    const vid = encodeURIComponent(catState.visitorId || obtenerOCrearVisitorIdCatalogo());
    const visitaParam = contarVisitaAhora ? `&contarVisita=1&vid=${vid}` : `&contarVisita=0&vid=${vid}`;
    const url = `${catState.apiUrl}${sep}action=getCatalogo${visitaParam}&t=${ahoraMs}`;
    const resp = await fetch(url, { cache: "no-store" });
    const json = await resp.json();

    if (!json || !json.success || !json.data) {
      throw new Error((json && json.error) || "Respuesta inválida del catálogo");
    }

    catState.visitaRegistradaEnSesion = true;
    if (contarVisitaAhora) {
      try { localStorage.setItem(STORAGE_KEYS.ULTIMA_VISITA_TS, String(ahoraMs)); } catch (e) {}
    }

    const lista = Array.isArray(json.data.productos) ? json.data.productos : [];
    const nuevosProductos = lista
      .filter((p) => p && (p.nombre || p.codigo))
      .map((p) => ({
        codigo: String(p.codigo || p.nombre || "").trim().toUpperCase(),
        nombre: String(p.nombre || p.codigo || "Producto").trim(),
        precioVentaCRC: Number(p.precioVentaCRC) || 0,
        precioVentaUSD: Number(p.precioVentaUSD) || 0,
        imagenUrl: String(p.imagenUrl || p.imagen || "").trim(),
        disponible: p.disponible !== false
      }))
      .sort((a, b) => {
        if (a.disponible !== b.disponible) return a.disponible ? -1 : 1;
        return a.nombre.localeCompare(b.nombre, "es");
      });

    const nuevaConfig = { ...catState.config };
    if (json.data.config) {
      if (json.data.config.nombreNegocio) {
        nuevaConfig.nombreNegocio = String(json.data.config.nombreNegocio).trim();
      }
      // Priorizar parámetro ?wa= solo si vino explícitamente en esta visita, de lo contrario usar el registrado en la app
      const urlWa = new URLSearchParams(window.location.search).get("wa");
      if (!urlWa && json.data.config.whatsappNegocio) {
        nuevaConfig.whatsappNegocio = String(json.data.config.whatsappNegocio).trim();
      }
      if (json.data.config.codigoReciente !== undefined) {
        nuevaConfig.codigoReciente = String(json.data.config.codigoReciente || "").trim().toUpperCase();
      }
      if (json.data.config.codigoMasVendido !== undefined) {
        nuevaConfig.codigoMasVendido = String(json.data.config.codigoMasVendido || "").trim().toUpperCase();
      }
      if (json.data.config.codigoMayorStock !== undefined) {
        nuevaConfig.codigoMayorStock = String(json.data.config.codigoMayorStock || "").trim().toUpperCase();
      }
      if (json.data.config.codigoMasConsultado !== undefined) {
        nuevaConfig.codigoMasConsultado = String(json.data.config.codigoMasConsultado || "").trim().toUpperCase();
      }
      if (Array.isArray(json.data.config.topConsultados)) {
        nuevaConfig.topConsultados = json.data.config.topConsultados
          .map((c) => String(c || "").trim().toUpperCase())
          .filter(Boolean);
      }
      nuevaConfig.rebajaActiva = normalizarRebajaCatalogo(json.data.config.rebajaActiva, nuevosProductos);
    }

    const cambioProductos = JSON.stringify(nuevosProductos) !== JSON.stringify(catState.productos);
    const cambioConfig = JSON.stringify(nuevaConfig) !== JSON.stringify(catState.config);

    // Guardar siempre el caché actualizado
    guardarCatalogoEnCacheLocal(nuevosProductos, nuevaConfig);

    // Nueva consulta en vivo al catálogo: rotar el producto central al azar en el banner
    catState.bannerCentroCodigo = "";

    // Solo re-renderizar si es primera carga o si realmente cambió algo, preservando el scroll para evitar saltos de pantalla
    if (!yaRenderizado || cambioProductos || cambioConfig) {
      const scrollActual = window.scrollY;
      catState.productos = nuevosProductos;
      catState.config = nuevaConfig;

      sincronizarPreciosEnCarrito();
      aplicarBrandingHeader();
      renderizarCatalogo();

      if (yaRenderizado && scrollActual > 0) {
        requestAnimationFrame(() => window.scrollTo(0, scrollActual));
      }
    } else {
      renderizarBannerDestacados();
    }

    actualizarSubtituloCache();

    // Evaluar pop-up inicial de rebaja respetando tutorial y límite diario UX
    setTimeout(() => intentarMostrarPopupRebajaInicial(), 450);

    // Precargar todas las fotos nuevas o faltantes en segundo plano para uso 100% offline
    setTimeout(() => precargarFotosEnSegundoPlano(catState.productos), 500);

    if (mostrarFeedback) {
      mostrarToast(`Catálogo actualizado (${catState.productos.length} productos)`, "success");
    }
  } catch (err) {
    console.error("[CATALOGO] Error cargando en vivo:", err);
    if (!yaRenderizado) {
      if (sub) sub.textContent = "Error al conectar";
      if (loading) loading.classList.add("hidden");
      if (secDisp) secDisp.classList.add("hidden");
      if (secBajo) secBajo.classList.add("hidden");
      if (empty) empty.classList.remove("hidden");
      document.getElementById("catalogoEmptyTitle").textContent = "No se pudo cargar el catálogo";
      document.getElementById("catalogoEmptyDesc").textContent = "Verifica tu conexión a internet o la URL del catálogo.";
      document.getElementById("btnAbrirConfigEmpty")?.classList.remove("hidden");
      if (mostrarFeedback) {
        mostrarToast("No se pudo actualizar el catálogo.", "error");
      }
    } else {
      // Si ya tenía caché renderizado, no molestar ni borrar la pantalla
      actualizarSubtituloCache();
      setTimeout(() => intentarMostrarPopupRebajaInicial(), 450);
      if (mostrarFeedback) {
        mostrarToast("Sin respuesta de red: manteniendo caché local 💾", "info");
      }
    }
  } finally {
    catState.cargando = false;
    if (icon) icon.classList.remove("animate-spin");
    if (loading) loading.classList.add("hidden");
  }
}

function mostrarEstadoSinUrl() {
  document.getElementById("catalogoLoading")?.classList.add("hidden");
  document.getElementById("catalogoSectionDisponibles")?.classList.add("hidden");
  document.getElementById("catalogoSectionBajoPedido")?.classList.add("hidden");
  document.getElementById("catalogoEmpty")?.classList.remove("hidden");
  document.getElementById("catalogoEmptyTitle").textContent = "Catálogo sin conectar";
  document.getElementById("catalogoEmptyDesc").textContent = "Configura el enlace del Google Sheets del catálogo para mostrar los productos.";
  document.getElementById("btnAbrirConfigEmpty")?.classList.remove("hidden");
  document.getElementById("catSyncSubtitle").textContent = "Pendiente de conexión";
  abrirModalConfigCatalogo();
}

function aplicarBrandingHeader() {
  const titleEl = document.getElementById("catHeaderTitle");
  const subModalEl = document.getElementById("modalCartHeaderSub");
  const nombre = catState.config.nombreNegocio || "DC El Destape";
  if (titleEl) titleEl.textContent = nombre;
  if (subModalEl) subModalEl.textContent = `${nombre} Licores`;
  document.title = `${nombre} - Catálogo`;
}

function sincronizarPreciosEnCarrito() {
  const mapa = {};
  catState.productos.forEach((p) => { mapa[p.codigo] = p; });
  let huboCambio = false;
  Object.keys(catState.carrito).forEach((cod) => {
    if (mapa[cod]) {
      catState.carrito[cod].nombre = mapa[cod].nombre;
      catState.carrito[cod].precioVentaCRC = mapa[cod].precioVentaCRC;
      catState.carrito[cod].precioVentaUSD = mapa[cod].precioVentaUSD;
      catState.carrito[cod].imagenUrl = mapa[cod].imagenUrl;
      catState.carrito[cod].disponible = mapa[cod].disponible !== false;
      huboCambio = true;
    }
  });
  if (huboCambio) {
    guardarCarritoLocal();
    renderizarCarritoUI();
  }
}

// ==========================================================================
// FORMATEADOR DE IMÁGENES (GOOGLE DRIVE + URLS WEB)
// ==========================================================================
function formatearUrlImagen(urlOrId) {
  if (!urlOrId || typeof urlOrId !== "string") return "";
  const trimmed = urlOrId.trim();
  if (!trimmed) return "";

  if (trimmed.startsWith("data:image/")) return trimmed;

  let driveId = null;
  const matchFileD = trimmed.match(/\/file\/d\/([a-zA-Z0-9_-]+)/);
  if (matchFileD && matchFileD[1]) driveId = matchFileD[1];

  if (!driveId) {
    const matchIdParam = trimmed.match(/[?&]id=([a-zA-Z0-9_-]+)/);
    if (matchIdParam && matchIdParam[1]) driveId = matchIdParam[1];
  }

  if (!driveId) {
    const matchGuc = trimmed.match(/googleusercontent\.com\/d\/([a-zA-Z0-9_-]+)/);
    if (matchGuc && matchGuc[1]) driveId = matchGuc[1];
  }

  if (!driveId && /^[a-zA-Z0-9_-]{25,50}$/.test(trimmed)) {
    driveId = trimmed;
  }

  if (driveId) {
    return `https://drive.google.com/thumbnail?id=${driveId}&sz=w400`;
  }

  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    return trimmed;
  }

  return trimmed;
}

function escaparHtml(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// ==========================================================================
// RENDERIZADO DEL CATÁLOGO Y BÚSQUEDA
// ==========================================================================
function filtrarCatalogo(texto, esFocoDirecto = false) {
  catState.busqueda = String(texto || "");
  const btnClear = document.getElementById("btnClearSearch");
  if (btnClear) {
    if (catState.busqueda.trim()) btnClear.classList.remove("hidden");
    else btnClear.classList.add("hidden");
  }
  renderizarCatalogo();

  clearTimeout(searchTrackTimer);
  const termino = catState.busqueda.trim();
  if (!esFocoDirecto && termino.length >= 3) {
    searchTrackTimer = setTimeout(() => {
      registrarConsultaCatalogo("BUSQUEDA", termino.toLowerCase(), termino);
    }, 1300);
  }
}

function limpiarBusquedaCatalogo() {
  const input = document.getElementById("searchCatalogo");
  if (input) input.value = "";
  filtrarCatalogo("");
}

function construirTarjetaProductoCatalogo(p) {
  const enCarrito = catState.carrito[p.codigo];
  const qty = enCarrito ? Number(enCarrito.cantidad) || 0 : 0;
  const imgUrl = formatearUrlImagen(p.imagenUrl);
  const nombreEsc = escaparHtml(p.nombre);
  const codEsc = escaparHtml(p.codigo);
  const esBajoPedido = p.disponible === false;

  const precioCRC = p.precioVentaCRC > 0
    ? fmtCRC(p.precioVentaCRC)
    : (p.precioVentaUSD > 0 ? fmtUSD(p.precioVentaUSD) : "Consultar");

  const subPrecioUSD = (p.precioVentaCRC > 0 && p.precioVentaUSD > 0)
    ? `<div class="text-[10px] text-slate-400 font-mono">${fmtUSD(p.precioVentaUSD)} USD</div>`
    : "";

  const badgeBajoPedido = esBajoPedido
    ? `<div class="mt-1 inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-amber-950/80 border border-amber-500/40 text-[9px] font-bold text-amber-300">
         <i data-lucide="clock" class="w-2.5 h-2.5"></i>
         <span>Bajo pedido • ~1 sem.</span>
       </div>`
    : "";

  const mediaHtml = imgUrl
    ? `<img src="${escaparHtml(imgUrl)}" alt="${nombreEsc}" loading="lazy"
         class="w-full h-full object-contain rounded-lg transition-transform duration-300 group-hover:scale-105 ${esBajoPedido ? "opacity-90" : ""}"
         onerror="this.parentElement.innerHTML='<div class=\\'flex flex-col items-center justify-center text-slate-600\\'><i data-lucide=\\'wine\\' class=\\'w-9 h-9 text-amber-500/40\\'></i></div>';">`
    : `<div class="flex flex-col items-center justify-center text-slate-600">
         <i data-lucide="wine" class="w-9 h-9 text-amber-500/40"></i>
       </div>`;

  const actionHtml = qty === 0
    ? `<button type="button" onclick="cambiarCantidadCarrito('${codEsc}', 1)"
         class="w-full flex items-center justify-between pt-2 border-t border-slate-800/80 group/btn active:scale-95 transition-all">
         <span class="text-[11px] font-extrabold uppercase tracking-wider text-slate-300 group-hover/btn:text-amber-300">Agregar</span>
         <span class="w-8 h-8 rounded-full bg-amber-400 hover:bg-amber-300 text-slate-950 flex items-center justify-center shadow-md shadow-amber-500/20">
           <i data-lucide="plus" class="w-4 h-4"></i>
         </span>
       </button>`
    : `<div class="w-full flex items-center justify-between pt-2 border-t border-amber-500/30 gap-1">
         <button type="button" onclick="cambiarCantidadCarrito('${codEsc}', -1)" title="Quitar uno"
           class="w-8 h-8 rounded-full bg-slate-800 hover:bg-rose-950/90 border border-slate-700 hover:border-rose-500/50 text-white flex items-center justify-center active:scale-90 transition-all">
           <i data-lucide="minus" class="w-3.5 h-3.5"></i>
         </button>
         <span class="text-xs font-black font-mono text-amber-300 px-1">${qty}</span>
         <button type="button" onclick="cambiarCantidadCarrito('${codEsc}', 1)" title="Agregar uno"
           class="w-8 h-8 rounded-full bg-amber-400 hover:bg-amber-300 text-slate-950 flex items-center justify-center shadow-md shadow-amber-500/20 active:scale-90 transition-all">
           <i data-lucide="plus" class="w-3.5 h-3.5"></i>
         </button>
       </div>`;

  return `
    <div class="group bg-slate-900/95 border ${qty > 0 ? "border-amber-400/70 shadow-amber-500/10" : "border-slate-800"} rounded-2xl p-2.5 flex flex-col justify-between shadow-lg transition-all">
      <div onclick="abrirDetalleProducto('${codEsc}')" class="cursor-pointer">
        <div class="aspect-square w-full rounded-xl bg-slate-950/90 border border-slate-800/80 overflow-hidden flex items-center justify-center p-2">
          ${mediaHtml}
        </div>
        <h3 class="text-xs font-bold text-slate-100 leading-snug line-clamp-2 mt-2.5 min-h-[2.15rem]">
          ${nombreEsc}
        </h3>
        ${badgeBajoPedido}
        <div class="mt-1.5">
          <div class="text-sm font-black text-emerald-400 font-mono leading-tight">${precioCRC}</div>
          ${subPrecioUSD}
        </div>
      </div>
      <div class="mt-2.5">
        ${actionHtml}
      </div>
    </div>
  `;
}

function irACatalogoDisponibles() {
  const sec = document.getElementById("catalogoHeaderCatalogo") || document.getElementById("catalogoSectionDisponibles");
  if (sec) sec.scrollIntoView({ behavior: "smooth", block: "start" });
}

function enfocarProductoBanner(codigo) {
  const prod = (catState.productos || []).find((p) => p.codigo === codigo);
  if (!prod) {
    irACatalogoDisponibles();
    return;
  }
  registrarConsultaCatalogo("PRODUCTO", prod.codigo, prod.nombre);
  const input = document.getElementById("searchCatalogo");
  if (input) input.value = prod.nombre;
  filtrarCatalogo(prod.nombre, true);
  window.scrollTo({ top: 0, behavior: "smooth" });
}

let prodDetalleActualCodigo = "";
function abrirDetalleProducto(codigo) {
  const prod = (catState.productos || []).find((p) => p.codigo === codigo);
  if (!prod) return;

  prodDetalleActualCodigo = prod.codigo;
  registrarConsultaCatalogo("PRODUCTO", prod.codigo, prod.nombre);

  const modal = document.getElementById("modalProductoDetalle");
  if (!modal) return;

  const imgUrl = formatearUrlImagen(prod.imagenUrl);
  const imgCont = document.getElementById("detProdImagenCont");
  if (imgCont) {
    imgCont.innerHTML = imgUrl
      ? `<img src="${escaparHtml(imgUrl)}" alt="${escaparHtml(prod.nombre)}" class="w-full h-full object-contain rounded-xl">`
      : `<i data-lucide="wine" class="w-16 h-16 text-amber-500/40"></i>`;
  }

  const nomEl = document.getElementById("detProdNombre");
  const crcEl = document.getElementById("detProdPrecioCRC");
  const usdEl = document.getElementById("detProdPrecioUSD");
  const badgeEl = document.getElementById("detProdBadge");
  if (nomEl) nomEl.textContent = prod.nombre;
  if (crcEl) crcEl.textContent = prod.precioVentaCRC > 0 ? fmtCRC(prod.precioVentaCRC) : "Consultar";
  if (usdEl) usdEl.textContent = prod.precioVentaUSD > 0 ? `${fmtUSD(prod.precioVentaUSD)} USD` : "";
  if (badgeEl) {
    badgeEl.innerHTML = prod.disponible === false
      ? `<span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-amber-950/90 border border-amber-500/40 text-[11px] font-bold text-amber-300"><i data-lucide="clock" class="w-3 h-3"></i> Bajo pedido • ~1 semana</span>`
      : `<span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-emerald-950/90 border border-emerald-500/40 text-[11px] font-bold text-emerald-300"><i data-lucide="check-circle-2" class="w-3 h-3"></i> Disponible • Entrega inmediata</span>`;
  }

  actualizarBotonDetalleProducto();
  modal.classList.remove("hidden");
  modal.classList.add("flex");
  inicializarIconos();
}

function actualizarBotonDetalleProducto() {
  const actCont = document.getElementById("detProdAccionCont");
  if (!actCont || !prodDetalleActualCodigo) return;
  const qty = catState.carrito[prodDetalleActualCodigo] ? Number(catState.carrito[prodDetalleActualCodigo].cantidad) || 0 : 0;
  const codEsc = escaparHtml(prodDetalleActualCodigo);
  if (qty <= 0) {
    actCont.innerHTML = `<button type="button" onclick="cambiarCantidadCarrito('${codEsc}', 1)" class="w-full py-3 bg-amber-400 hover:bg-amber-300 text-slate-950 font-black text-xs uppercase tracking-wider rounded-2xl shadow-lg shadow-amber-500/20 flex items-center justify-center gap-2 active:scale-95 transition-all"><i data-lucide="plus" class="w-4 h-4"></i><span>Agregar al pedido</span></button>`;
  } else {
    actCont.innerHTML = `
      <div class="w-full flex items-center justify-between bg-slate-950 border border-amber-500/40 rounded-2xl p-1.5 gap-2">
        <button type="button" onclick="cambiarCantidadCarrito('${codEsc}', -1)" class="w-10 h-10 rounded-xl bg-slate-800 hover:bg-rose-950/90 border border-slate-700 text-white flex items-center justify-center active:scale-90 transition-all"><i data-lucide="minus" class="w-4 h-4"></i></button>
        <div class="text-center"><div class="text-sm font-black font-mono text-amber-300">${qty} en tu pedido</div></div>
        <button type="button" onclick="cambiarCantidadCarrito('${codEsc}', 1)" class="w-10 h-10 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 flex items-center justify-center active:scale-90 transition-all"><i data-lucide="plus" class="w-4 h-4"></i></button>
      </div>`;
  }
  inicializarIconos();
}

function cerrarDetalleProducto() {
  const modal = document.getElementById("modalProductoDetalle");
  if (!modal) return;
  modal.classList.add("hidden");
  modal.classList.remove("flex");
}

function renderizarBannerDestacados() {
  const banner = document.getElementById("catalogoHeroBanner");
  const showcase = document.getElementById("heroBannerShowcase");
  if (!banner || !showcase) return;

  const hayBusqueda = catState.busqueda.trim().length > 0;
  const conFoto = (catState.productos || []).filter((p) => !!formatearUrlImagen(p.imagenUrl));
  if (hayBusqueda || conFoto.length === 0) {
    banner.classList.add("hidden");
    return;
  }

  banner.classList.remove("hidden");

  // 1. Centro: Producto elegido al azar por consulta (sin fijar por más consultado)
  const codRec = (catState.config.codigoReciente || "").toUpperCase();
  const codMax = (catState.config.codigoMayorStock || "").toUpperCase();
  const poolSinExtremos = conFoto.filter((p) => p.codigo !== codRec && p.codigo !== codMax);
  const poolBase = poolSinExtremos.length > 0 ? poolSinExtremos : conFoto;
  const poolDisponibles = poolBase.filter((p) => p.disponible !== false);
  const poolFinal = poolDisponibles.length > 0 ? poolDisponibles : poolBase;

  let prodCentro = catState.bannerCentroCodigo
    ? poolFinal.find((p) => p.codigo === catState.bannerCentroCodigo)
    : null;
  if (!prodCentro) {
    const sinRepetir = (poolFinal.length > 1 && catState.bannerCentroAnterior)
      ? poolFinal.filter((p) => p.codigo !== catState.bannerCentroAnterior)
      : poolFinal;
    prodCentro = sinRepetir[Math.floor(Math.random() * sinRepetir.length)];
    catState.bannerCentroCodigo = prodCentro ? prodCentro.codigo : "";
    catState.bannerCentroAnterior = catState.bannerCentroCodigo;
  }

  // 2. Lado izquierdo: Producto recién ingresado (evitando repetir el del centro si hay más con foto)
  let prodIzq = conFoto.find((p) => p.codigo === codRec && p.codigo !== prodCentro.codigo)
    || conFoto.find((p) => p.disponible !== false && p.codigo !== prodCentro.codigo && p.codigo !== codMax)
    || conFoto.find((p) => p.codigo !== prodCentro.codigo)
    || conFoto[0];

  // 3. Lado derecho: Producto con mayor inventario (evitando repetir centro ni izquierda si hay más con foto)
  let prodDer = conFoto.find((p) => p.codigo === codMax && p.codigo !== prodIzq.codigo && p.codigo !== prodCentro.codigo)
    || conFoto.find((p) => p.disponible !== false && p.codigo !== prodIzq.codigo && p.codigo !== prodCentro.codigo)
    || conFoto.find((p) => p.codigo !== prodCentro.codigo && p.codigo !== prodIzq.codigo)
    || conFoto[conFoto.length - 1]
    || prodIzq;

  // Arcos grandes y limpios sin etiquetas encima para maximizar el tamaño de la foto y llenar el banner
  const construirArco = (prod, esCentro = false) => {
    const imgUrl = formatearUrlImagen(prod.imagenUrl);
    const nombreEsc = escaparHtml(prod.nombre);
    const codEsc = escaparHtml(prod.codigo);
    const alturaCls = esCentro
      ? "h-72 sm:h-80 rounded-t-[68px] border-amber-400/70 bg-slate-950 shadow-xl shadow-amber-500/20 z-10"
      : "h-60 sm:h-[272px] rounded-t-[54px] border-amber-500/35 bg-slate-950/95";

    return `
      <button type="button" onclick="enfocarProductoBanner('${codEsc}')" title="${nombreEsc}"
        class="group relative flex items-center justify-center border border-b-0 ${alturaCls} overflow-hidden active:scale-95 transition-all">
        <img src="${escaparHtml(imgUrl)}" alt="${nombreEsc}" loading="eager"
          class="w-full h-full object-cover object-center group-hover:scale-105 transition-transform duration-300">
      </button>
    `;
  };

  showcase.innerHTML =
    construirArco(prodIzq, false) +
    construirArco(prodCentro, true) +
    construirArco(prodDer, false);
}

function renderizarCatalogo() {
  renderizarBannerDestacados();
  const secDisp = document.getElementById("catalogoSectionDisponibles");
  const secBajo = document.getElementById("catalogoSectionBajoPedido");
  const gridDisp = document.getElementById("catalogoGridDisponibles");
  const gridBajo = document.getElementById("catalogoGridBajoPedido");
  const dispBadge = document.getElementById("catalogoDispCountBadge");
  const bajoBadge = document.getElementById("catalogoBajoCountBadge");
  const empty = document.getElementById("catalogoEmpty");
  const countBadge = document.getElementById("catalogoCountBadge");
  const loading = document.getElementById("catalogoLoading");
  if (!gridDisp || !gridBajo) return;

  if (loading) loading.classList.add("hidden");

  const q = catState.busqueda.trim().toLowerCase();
  const filtrados = catState.productos.filter((p) => {
    if (!q) return true;
    return p.nombre.toLowerCase().includes(q);
  });

  if (countBadge) {
    countBadge.textContent = `${filtrados.length} producto${filtrados.length === 1 ? "" : "s"}`;
  }

  if (filtrados.length === 0) {
    if (secDisp) secDisp.classList.add("hidden");
    if (secBajo) secBajo.classList.add("hidden");
    if (empty) {
      empty.classList.remove("hidden");
      document.getElementById("catalogoEmptyTitle").textContent = q
        ? `Sin resultados para "${catState.busqueda.trim()}"`
        : "No hay productos en el catálogo";
      document.getElementById("catalogoEmptyDesc").textContent = q
        ? "Prueba buscando con otro nombre."
        : "Sincroniza los productos desde la aplicación principal.";
      document.getElementById("btnAbrirConfigEmpty")?.classList.add("hidden");
    }
    inicializarIconos();
    return;
  }

  if (empty) empty.classList.add("hidden");

  const disponibles = filtrados.filter((p) => p.disponible !== false);
  const bajoPedido = filtrados.filter((p) => p.disponible === false);

  if (disponibles.length > 0) {
    if (secDisp) secDisp.classList.remove("hidden");
    if (dispBadge) dispBadge.textContent = `${disponibles.length}`;
    gridDisp.innerHTML = disponibles.map(construirTarjetaProductoCatalogo).join("");
  } else {
    if (secDisp) secDisp.classList.add("hidden");
    gridDisp.innerHTML = "";
  }

  if (bajoPedido.length > 0) {
    if (secBajo) secBajo.classList.remove("hidden");
    if (bajoBadge) bajoBadge.textContent = `${bajoPedido.length} producto${bajoPedido.length === 1 ? "" : "s"}`;
    gridBajo.innerHTML = bajoPedido.map(construirTarjetaProductoCatalogo).join("");
  } else {
    if (secBajo) secBajo.classList.add("hidden");
    gridBajo.innerHTML = "";
  }

  inicializarIconos();
}

// ==========================================================================
// CARRITO DE COMPRAS
// ==========================================================================
function cambiarCantidadCarrito(codigo, delta) {
  const prod = catState.productos.find((p) => p.codigo === codigo) || catState.carrito[codigo];
  if (!prod) return;

  const actual = catState.carrito[codigo] ? catState.carrito[codigo].cantidad : 0;
  const nueva = actual + delta;

  if (nueva <= 0) {
    delete catState.carrito[codigo];
  } else {
    if (actual === 0 && delta > 0) {
      registrarConsultaCatalogo("PRODUCTO", prod.codigo, prod.nombre);
    }
    catState.carrito[codigo] = {
      codigo: prod.codigo,
      nombre: prod.nombre,
      precioVentaCRC: Number(prod.precioVentaCRC) || 0,
      precioVentaUSD: Number(prod.precioVentaUSD) || 0,
      imagenUrl: prod.imagenUrl || "",
      disponible: prod.disponible !== false,
      cantidad: nueva
    };
  }

  guardarCarritoLocal();
  renderizarCatalogo();
  renderizarCarritoUI();
  renderizarModalCarritoItems();
  actualizarBotonDetalleProducto();
}

function vaciarCarrito() {
  if (Object.keys(catState.carrito).length === 0) return;
  catState.carrito = {};
  guardarCarritoLocal();
  renderizarCatalogo();
  renderizarCarritoUI();
  renderizarModalCarritoItems();
  mostrarToast("Carrito vaciado.", "info");
}

function obtenerTotalesCarrito() {
  const items = Object.values(catState.carrito || {});
  let totalUnidades = 0;
  let totalCRC = 0;
  let totalUSD = 0;

  items.forEach((it) => {
    const cant = Number(it.cantidad) || 0;
    totalUnidades += cant;
    totalCRC += cant * (Number(it.precioVentaCRC) || 0);
    totalUSD += cant * (Number(it.precioVentaUSD) || 0);
  });

  return { items, totalUnidades, totalCRC, totalUSD };
}

function renderizarCarritoUI() {
  const { totalUnidades, totalCRC } = obtenerTotalesCarrito();

  const headerBadge = document.getElementById("headerCartBadge");
  const bottomBadge = document.getElementById("bottomCartBadge");
  const bottomSummary = document.getElementById("bottomCartSummary");
  const bottomBtnLabel = document.getElementById("bottomCartBtnLabel");

  if (headerBadge) {
    headerBadge.textContent = totalUnidades;
    if (totalUnidades > 0) headerBadge.classList.remove("hidden");
    else headerBadge.classList.add("hidden");
  }

  if (bottomBadge) bottomBadge.textContent = totalUnidades;

  if (bottomSummary) {
    bottomSummary.textContent = totalUnidades > 0
      ? `${totalUnidades} producto${totalUnidades === 1 ? "" : "s"} • ${fmtCRC(totalCRC)}`
      : "0 productos";
  }

  if (bottomBtnLabel) {
    bottomBtnLabel.textContent = totalUnidades > 0 ? "Enviar" : "Ver";
  }
}

function abrirModalCarrito() {
  const modal = document.getElementById("modalCarrito");
  if (!modal) return;
  renderizarModalCarritoItems();
  modal.classList.remove("hidden");
  modal.classList.add("flex");
  inicializarIconos();
}

function cerrarModalCarrito() {
  const modal = document.getElementById("modalCarrito");
  if (!modal) return;
  modal.classList.add("hidden");
  modal.classList.remove("flex");
}

function renderizarModalCarritoItems() {
  const cont = document.getElementById("modalCartItems");
  const footer = document.getElementById("modalCartFooter");
  const totalCRCEl = document.getElementById("modalCartTotalCRC");
  const totalUSDEl = document.getElementById("modalCartTotalUSD");
  if (!cont) return;

  const { items, totalCRC, totalUSD } = obtenerTotalesCarrito();

  if (items.length === 0) {
    cont.innerHTML = `
      <div class="py-10 text-center space-y-2.5">
        <div class="w-12 h-12 mx-auto rounded-2xl bg-slate-800 border border-slate-700 flex items-center justify-center text-amber-400">
          <i data-lucide="shopping-bag" class="w-6 h-6"></i>
        </div>
        <div class="text-sm font-bold text-white">Tu carrito está vacío</div>
        <p class="text-xs text-slate-400">Agrega los licores que deseas consultar o pedir.</p>
      </div>
    `;
    if (footer) footer.classList.add("hidden");
    inicializarIconos();
    return;
  }

  if (footer) footer.classList.remove("hidden");
  if (totalCRCEl) totalCRCEl.textContent = fmtCRC(totalCRC);
  if (totalUSDEl) totalUSDEl.textContent = totalUSD > 0 ? `${fmtUSD(totalUSD)} USD` : "";

  cont.innerHTML = items.map((it) => {
    const imgUrl = formatearUrlImagen(it.imagenUrl);
    const subCRC = (Number(it.cantidad) || 0) * (Number(it.precioVentaCRC) || 0);
    const codEsc = escaparHtml(it.codigo);
    const nomEsc = escaparHtml(it.nombre);
    const bajoBadge = it.disponible === false
      ? `<div class="text-[9.5px] font-bold text-amber-300">🕒 Bajo pedido • entrega aprox. 1 semana</div>`
      : "";

    const imgHtml = imgUrl
      ? `<img src="${escaparHtml(imgUrl)}" alt="${nomEsc}" class="w-11 h-11 rounded-xl object-contain bg-slate-950 border border-slate-800 p-1 shrink-0" onerror="this.outerHTML='<div class=\\'w-11 h-11 rounded-xl bg-slate-950 border border-slate-800 flex items-center justify-center text-amber-400 shrink-0\\'><i data-lucide=\\'wine\\' class=\\'w-5 h-5\\'></i></div>';">`
      : `<div class="w-11 h-11 rounded-xl bg-slate-950 border border-slate-800 flex items-center justify-center text-amber-400 shrink-0"><i data-lucide="wine" class="w-5 h-5"></i></div>`;

    return `
      <div class="p-2.5 bg-slate-950/80 border border-slate-800 rounded-2xl flex items-center justify-between gap-2.5">
        <div class="flex items-center gap-2.5 min-w-0 flex-1">
          ${imgHtml}
          <div class="min-w-0 flex-1">
            <div class="text-xs font-bold text-white truncate">${nomEsc}</div>
            ${bajoBadge}
            <div class="text-[11px] font-mono text-emerald-400 font-bold">${fmtCRC(it.precioVentaCRC)} c/u</div>
            <div class="text-[10px] font-mono text-slate-400">Subtotal: ${fmtCRC(subCRC)}</div>
          </div>
        </div>

        <div class="flex items-center gap-1.5 shrink-0">
          <button type="button" onclick="cambiarCantidadCarrito('${codEsc}', -1)" class="w-7 h-7 rounded-full bg-slate-800 hover:bg-slate-700 border border-slate-700 text-white flex items-center justify-center active:scale-90">
            <i data-lucide="minus" class="w-3 h-3"></i>
          </button>
          <span class="text-xs font-black font-mono text-amber-300 w-5 text-center">${it.cantidad}</span>
          <button type="button" onclick="cambiarCantidadCarrito('${codEsc}', 1)" class="w-7 h-7 rounded-full bg-amber-400 hover:bg-amber-300 text-slate-950 flex items-center justify-center active:scale-90">
            <i data-lucide="plus" class="w-3 h-3"></i>
          </button>
        </div>
      </div>
    `;
  }).join("");

  inicializarIconos();
}

// ==========================================================================
// ENVÍO DE PEDIDO / CONSULTA POR WHATSAPP
// ==========================================================================
function normalizarTelefonoWhatsApp(tel = "") {
  const digits = String(tel || "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.length === 8) return "506" + digits;
  return digits;
}

function enviarPedidoWhatsApp() {
  const { items, totalUnidades, totalCRC, totalUSD } = obtenerTotalesCarrito();
  if (items.length === 0) {
    mostrarToast("Agrega al menos un producto primero.", "error");
    return;
  }

  const nombreCliente = (document.getElementById("clienteNombrePedido")?.value || "").trim();
  const notaCliente = (document.getElementById("clienteNotaPedido")?.value || "").trim();
  const negocio = catState.config.nombreNegocio || "DC El Destape";

  let msg = `🍷 *PEDIDO / CONSULTA - ${negocio.toUpperCase()}* 🍷\n`;
  if (nombreCliente) msg += `👤 *Cliente:* ${nombreCliente}\n`;
  if (notaCliente) msg += `📍 *Nota:* ${notaCliente}\n`;
  msg += `--------------------------------\n`;

  items.forEach((it, idx) => {
    const subCRC = (Number(it.cantidad) || 0) * (Number(it.precioVentaCRC) || 0);
    const etiquetaBajo = it.disponible === false ? " _(Bajo pedido - entrega aprox. 1 semana)_" : "";
    msg += `${idx + 1}. *${it.nombre}*${etiquetaBajo}\n`;
    msg += `   Cant: ${it.cantidad} × ${fmtCRC(it.precioVentaCRC)} = *${fmtCRC(subCRC)}*\n`;
  });

  msg += `--------------------------------\n`;
  msg += `🛍️ *Total Productos:* ${totalUnidades}\n`;
  msg += `💰 *Total Estimado:* *${fmtCRC(totalCRC)}*`;
  if (totalUSD > 0) msg += ` (${fmtUSD(totalUSD)} USD)`;
  msg += `\n\n¡Hola! Me gustaría confirmar disponibilidad y coordinar estos productos.`;

  const waDigits = normalizarTelefonoWhatsApp(catState.config.whatsappNegocio);
  const encoded = encodeURIComponent(msg);
  const waUrl = waDigits
    ? `https://wa.me/${waDigits}?text=${encoded}`
    : `https://wa.me/?text=${encoded}`;

  // 1. Trasladar el mensaje completo a WhatsApp
  const win = window.open(waUrl, "_blank");

  // 2. Vaciar el carrito automáticamente una vez armado y enviado a WhatsApp
  limpiarCarritoDespuesDeEnvio();

  if (!win) {
    // Respaldo si el navegador/PWA bloqueó ventanas emergentes
    window.location.href = waUrl;
  }
}

function limpiarCarritoDespuesDeEnvio() {
  catState.carrito = {};
  guardarCarritoLocal();

  const notaEl = document.getElementById("clienteNotaPedido");
  if (notaEl) notaEl.value = "";

  cerrarModalCarrito();
  renderizarCatalogo();
  renderizarCarritoUI();
  renderizarModalCarritoItems();
  mostrarToast("Mensaje cargado en WhatsApp. Carrito limpiado ✅", "success");
}

// ==========================================================================
// CONFIGURACIÓN DE CONEXIÓN Y TOASTS
// ==========================================================================
function abrirModalConfigCatalogo() {
  const modal = document.getElementById("modalConfigCatalogo");
  const input = document.getElementById("inputCatalogoApiUrl");
  if (input) input.value = catState.apiUrl || "";
  if (modal) {
    modal.classList.remove("hidden");
    modal.classList.add("flex");
  }
  inicializarIconos();
}

function cerrarModalConfigCatalogo() {
  const modal = document.getElementById("modalConfigCatalogo");
  if (modal) {
    modal.classList.add("hidden");
    modal.classList.remove("flex");
  }
}

function guardarConfigCatalogo() {
  const input = document.getElementById("inputCatalogoApiUrl");
  const url = (input ? input.value : "").trim();
  if (!url || !url.startsWith("http")) {
    mostrarToast("Ingresa una URL válida de Google Apps Script.", "error");
    return;
  }
  catState.apiUrl = url;
  try { localStorage.setItem(STORAGE_KEYS.API_URL, url); } catch (e) {}
  cerrarModalConfigCatalogo();
  cargarCatalogoEnVivo(true);
}

// ==========================================================================
// TUTORIAL DE BIENVENIDA E INSTRUCCIONES (SOLO PRIMERA VISITA SIN CACHÉ)
// ==========================================================================
function abrirModalTutorial(directoAPasos = false) {
  const modal = document.getElementById("modalTutorialCatalogo");
  const preguntaView = document.getElementById("tutorialPreguntaView");
  const pasosView = document.getElementById("tutorialPasosView");
  if (!modal || !preguntaView || !pasosView) return;

  if (directoAPasos) {
    preguntaView.classList.add("hidden");
    pasosView.classList.remove("hidden");
  } else {
    pasosView.classList.add("hidden");
    preguntaView.classList.remove("hidden");
  }

  modal.classList.remove("hidden");
  modal.classList.add("flex");
  inicializarIconos();
}

function mostrarInstruccionesTutorial() {
  const preguntaView = document.getElementById("tutorialPreguntaView");
  const pasosView = document.getElementById("tutorialPasosView");
  if (preguntaView) preguntaView.classList.add("hidden");
  if (pasosView) pasosView.classList.remove("hidden");
  try { localStorage.setItem(STORAGE_KEYS.TUTORIAL_VISTO, "1"); } catch (e) {}
  inicializarIconos();
}

function cerrarModalTutorial() {
  const modal = document.getElementById("modalTutorialCatalogo");
  if (modal) {
    modal.classList.add("hidden");
    modal.classList.remove("flex");
  }
  tutorialPendienteEnEstaApertura = false;
  try { localStorage.setItem(STORAGE_KEYS.TUTORIAL_VISTO, "1"); } catch (e) {}
  setTimeout(() => intentarMostrarPopupRebajaInicial(), 250);
}

// ==========================================================================
// ALERTA EMERGENTE DE REBAJA (UX: 1 VEZ/DÍA DURANTE 4 DÍAS, POST-TUTORIAL)
// ==========================================================================
function obtenerFechaLocalYYYYMMDD(ts = Date.now()) {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function normalizarRebajaCatalogo(rawVal, listaProductos = catState.productos) {
  if (!rawVal) return null;
  let obj = rawVal;
  if (typeof rawVal === "string") {
    const txt = rawVal.trim();
    if (!txt) return null;
    try {
      obj = JSON.parse(txt);
    } catch (e) {
      return null;
    }
  }
  if (!obj || typeof obj !== "object") return null;

  const codigo = String(obj.codigo || "").trim().toUpperCase();
  const precioAnteriorCRC = Number(obj.precioAnteriorCRC) || 0;
  let precioNuevoCRC = Number(obj.precioNuevoCRC) || 0;
  const diasDuracion = Math.max(1, Math.min(30, Number(obj.diasDuracion) || MAX_DIAS_CAMPANA_REBAJA_DEFAULT));
  const fechaInicioMs = Number(obj.fechaInicioMs) || 0;

  if (!codigo || precioAnteriorCRC <= 0 || precioNuevoCRC <= 0 || precioNuevoCRC >= precioAnteriorCRC) {
    return null;
  }
  if (fechaInicioMs > 0 && (Date.now() - fechaInicioMs) >= diasDuracion * 86400000) {
    return null;
  }

  let nombre = String(obj.nombre || codigo).trim();
  let imagenUrl = String(obj.imagenUrl || "").trim();
  let precioNuevoUSD = Number(obj.precioNuevoUSD) || 0;
  let disponible = true;

  const prodVivo = Array.isArray(listaProductos)
    ? listaProductos.find((p) => p && String(p.codigo || "").trim().toUpperCase() === codigo)
    : null;
  if (prodVivo) {
    if (Number(prodVivo.precioVentaCRC) >= precioAnteriorCRC) {
      return null;
    }
    if (prodVivo.nombre) nombre = String(prodVivo.nombre).trim();
    if (prodVivo.imagenUrl) imagenUrl = String(prodVivo.imagenUrl).trim();
    if (Number(prodVivo.precioVentaCRC) > 0) precioNuevoCRC = Number(prodVivo.precioVentaCRC);
    if (Number(prodVivo.precioVentaUSD) > 0) precioNuevoUSD = Number(prodVivo.precioVentaUSD);
    disponible = prodVivo.disponible !== false;
  }

  return {
    id: String(obj.id || `${codigo}_${fechaInicioMs || precioNuevoCRC}`).trim(),
    codigo,
    nombre: nombre || codigo,
    imagenUrl,
    precioAnteriorCRC,
    precioNuevoCRC,
    precioAnteriorUSD: Number(obj.precioAnteriorUSD) || 0,
    precioNuevoUSD,
    fechaInicioMs: fechaInicioMs || Date.now(),
    diasDuracion,
    disponible
  };
}

function leerMapaHistorialRebajas() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.REBAJA_HISTORIAL);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (e) {
    return {};
  }
}

function guardarMapaHistorialRebajas(mapa) {
  try {
    localStorage.setItem(STORAGE_KEYS.REBAJA_HISTORIAL, JSON.stringify(mapa || {}));
  } catch (e) {}
}

function hayOtroModalAbiertoParaRebaja() {
  const ids = [
    "modalTutorialCatalogo",
    "modalCarrito",
    "modalProductoDetalle",
    "modalConfigCatalogo",
    "modalRebajaCatalogo"
  ];
  return ids.some((id) => {
    const el = document.getElementById(id);
    return el && !el.classList.contains("hidden");
  });
}

function debeMostrarModalRebaja(rebaja) {
  if (!rebaja || !rebaja.id) return false;
  if (tutorialPendienteEnEstaApertura) return false;
  if (hayOtroModalAbiertoParaRebaja()) return false;

  const mapa = leerMapaHistorialRebajas();
  const hist = mapa[rebaja.id];
  if (hist) {
    if (hist.convertido) return false;
    if ((Number(hist.vistas) || 0) >= MAX_VISTAS_REBAJA_POR_USUARIO) return false;
    const hoy = obtenerFechaLocalYYYYMMDD();
    if (hist.ultimoDia === hoy) {
      const vistasHoy = hist.vistasHoy !== undefined ? (Number(hist.vistasHoy) || 0) : 1;
      if (vistasHoy >= MAX_VISTAS_REBAJA_POR_DIA) return false;
    }
  }
  return true;
}

function registrarVistaRebaja(rebajaId) {
  if (!rebajaId) return;
  const mapa = leerMapaHistorialRebajas();
  const hoy = obtenerFechaLocalYYYYMMDD();
  const prev = mapa[rebajaId] || { vistas: 0, vistasHoy: 0, ultimoDia: "", convertido: false };
  const prevHoy = prev.ultimoDia === hoy
    ? (prev.vistasHoy !== undefined ? (Number(prev.vistasHoy) || 0) : 1)
    : 0;
  mapa[rebajaId] = {
    vistas: (Number(prev.vistas) || 0) + 1,
    vistasHoy: prevHoy + 1,
    ultimoDia: hoy,
    convertido: !!prev.convertido
  };
  guardarMapaHistorialRebajas(mapa);
}

function marcarRebajaConvertida(rebajaId) {
  if (!rebajaId) return;
  const mapa = leerMapaHistorialRebajas();
  const hoy = obtenerFechaLocalYYYYMMDD();
  const prev = mapa[rebajaId] || { vistas: 1, vistasHoy: 1, ultimoDia: hoy, convertido: false };
  const prevHoy = prev.ultimoDia === hoy
    ? Math.max(1, prev.vistasHoy !== undefined ? (Number(prev.vistasHoy) || 0) : 1)
    : 1;
  mapa[rebajaId] = {
    vistas: Math.max(1, Number(prev.vistas) || 1),
    vistasHoy: prevHoy,
    ultimoDia: hoy,
    convertido: true
  };
  guardarMapaHistorialRebajas(mapa);
}

function intentarMostrarPopupRebajaInicial() {
  const rebaja = normalizarRebajaCatalogo(catState.config && catState.config.rebajaActiva, catState.productos);
  if (!debeMostrarModalRebaja(rebaja)) return false;

  const modal = document.getElementById("modalRebajaCatalogo");
  if (!modal) return false;

  rebajaActivaModalActual = rebaja;

  const imgUrl = formatearUrlImagen(rebaja.imagenUrl);
  const imgCont = document.getElementById("rebajaProdImagenCont");
  if (imgCont) {
    imgCont.innerHTML = imgUrl
      ? `<img src="${escaparHtml(imgUrl)}" alt="${escaparHtml(rebaja.nombre)}" class="w-full h-full object-contain rounded-xl">`
      : `<i data-lucide="wine" class="w-16 h-16 text-rose-400/50"></i>`;
  }

  const nomEl = document.getElementById("rebajaProdNombre");
  const prevEl = document.getElementById("rebajaPrecioAnterior");
  const newEl = document.getElementById("rebajaPrecioNuevo");
  const usdEl = document.getElementById("rebajaPrecioUSD");
  const ahorroEl = document.getElementById("rebajaAhorroBadge");
  const badgePct = document.getElementById("rebajaDescuentoBadge");
  const btnAprovecharLabel = document.getElementById("btnAprovecharRebajaLabel");

  if (nomEl) nomEl.textContent = rebaja.nombre;
  if (prevEl) prevEl.textContent = fmtCRC(rebaja.precioAnteriorCRC);
  if (newEl) newEl.textContent = fmtCRC(rebaja.precioNuevoCRC);
  if (usdEl) usdEl.textContent = rebaja.precioNuevoUSD > 0 ? `${fmtUSD(rebaja.precioNuevoUSD)} USD` : "";

  const ahorroCRC = Math.max(0, rebaja.precioAnteriorCRC - rebaja.precioNuevoCRC);
  if (ahorroEl) {
    if (ahorroCRC > 0) {
      ahorroEl.textContent = `AHORRÁS ${fmtCRC(ahorroCRC)}`;
      ahorroEl.classList.remove("hidden");
    } else {
      ahorroEl.classList.add("hidden");
    }
  }

  const pctDesc = Math.round((ahorroCRC / rebaja.precioAnteriorCRC) * 100);
  if (badgePct) {
    if (pctDesc >= 1) {
      badgePct.textContent = `-${pctDesc}%`;
      badgePct.classList.remove("hidden");
    } else {
      badgePct.classList.add("hidden");
    }
  }

  if (btnAprovecharLabel) {
    btnAprovecharLabel.textContent = rebaja.disponible !== false ? "Agregar oferta al carrito" : "Ver producto en oferta";
  }

  registrarVistaRebaja(rebaja.id);
  modal.classList.remove("hidden");
  modal.classList.add("flex");
  inicializarIconos();
  return true;
}

function cerrarModalRebaja() {
  const modal = document.getElementById("modalRebajaCatalogo");
  if (modal) {
    modal.classList.add("hidden");
    modal.classList.remove("flex");
  }
}

function aprovecharRebajaCatalogo() {
  const rebaja = rebajaActivaModalActual;
  if (!rebaja) {
    cerrarModalRebaja();
    return;
  }
  marcarRebajaConvertida(rebaja.id);
  registrarConsultaCatalogo("PRODUCTO", rebaja.codigo, rebaja.nombre);
  cerrarModalRebaja();

  const prodVivo = (catState.productos || []).find((p) => p.codigo === rebaja.codigo);
  if (prodVivo) {
    if (prodVivo.disponible !== false) {
      cambiarCantidadCarrito(prodVivo.codigo, 1);
      mostrarToast(`Agregado al carrito: ${prodVivo.nombre} 🏷️`, "success");
    } else {
      abrirDetalleProducto(prodVivo.codigo);
    }
  }
}

let toastTimer = null;
function mostrarToast(msg, tipo = "info") {
  const toast = document.getElementById("toast");
  const box = document.getElementById("toastBox");
  const icon = document.getElementById("toastIcon");
  const msgEl = document.getElementById("toastMsg");
  if (!toast || !box || !msgEl) return;

  msgEl.textContent = msg;
  if (tipo === "success") {
    box.className = "px-4 py-2.5 rounded-2xl shadow-2xl flex items-center gap-2.5 text-xs font-semibold border bg-emerald-950/95 border-emerald-500/50 text-emerald-200";
    if (icon) icon.setAttribute("data-lucide", "check-circle");
  } else if (tipo === "error") {
    box.className = "px-4 py-2.5 rounded-2xl shadow-2xl flex items-center gap-2.5 text-xs font-semibold border bg-rose-950/95 border-rose-500/50 text-rose-200";
    if (icon) icon.setAttribute("data-lucide", "alert-circle");
  } else {
    box.className = "px-4 py-2.5 rounded-2xl shadow-2xl flex items-center gap-2.5 text-xs font-semibold border bg-slate-900/95 border-amber-500/40 text-amber-200";
    if (icon) icon.setAttribute("data-lucide", "info");
  }

  inicializarIconos();
  toast.classList.remove("-translate-y-24", "opacity-0", "pointer-events-none");
  toast.classList.add("translate-y-0", "opacity-100");

  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.classList.add("-translate-y-24", "opacity-0", "pointer-events-none");
    toast.classList.remove("translate-y-0", "opacity-100");
  }, 2600);
}
