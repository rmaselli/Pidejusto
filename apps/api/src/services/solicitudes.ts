import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "@pidejusto/db";
import {
  aprobadorSolicitantes,
  bitacora,
  bodegas,
  sapPostLines,
  solicitudLineas,
  solicitudes,
  sequences,
  articulos,
  empresas,
  existencias,
  consumoTrimestral,
  tiposDocumento,
  users,
} from "@pidejusto/db";
import {
  abiertasQty,
  alerta,
  baseProy,
  calcMinMax,
  canApprove,
  cadenaNiveles,
  codigoDeRol,
  COMPROMETEN,
  consolidar,
  contableFrom,
  disponible,
  estadoPendiente,
  evalBudget,
  filasPost,
  nextEstadoAfterApprove,
  nivelDeEstado,
  MAX_LINEAS_SOLICITUD,
  pad,
  rutaConNivelesActivos,
  rutaDe,
  sugerida,
  type ClaseSolicitud,
  type ContableImputacion,
  type LineaSolicitud,
  type SolicitudEstado,
  type SolicitudPostRow,
  type UserInfo,
} from "@pidejusto/shared";
import {
  getContableContext,
  getMatriz,
  getParams,
  listNiveles,
  presupuestoBase,
} from "./catalog.js";
import { resolveTransaccion, allocateDocumentNumber } from "./maestros.js";
import type { SapProvider } from "../sap/index.js";
import { config } from "../config.js";
import {
  GatewayError,
  buscarOrdenesDePedidos,
  gatewayCompanyFor,
  cuentaSapParaEnvio,
  listWarehousesGateway,
  getOrdenCompraDePedido,
  getPurchaseRequest,
  postPurchaseRequest,
} from "../sap/gateway.js";

async function nextSeq(db: Db, name: "req" | "doc") {
  const [seq] = await db
    .update(sequences)
    .set({ value: sql`${sequences.value} + 1` })
    .where(eq(sequences.name, name))
    .returning();
  return seq.value;
}

async function loadOpenReqs(db: Db) {
  const reqs = await db.select().from(solicitudes);
  const ids = reqs.map((r) => r.id);
  const lines =
    ids.length === 0
      ? []
      : await db
          .select()
          .from(solicitudLineas)
          .where(inArray(solicitudLineas.solicitudId, ids));
  const byReq = new Map<string, typeof lines>();
  for (const l of lines) {
    const arr = byReq.get(l.solicitudId) || [];
    arr.push(l);
    byReq.set(l.solicitudId, arr);
  }
  return reqs.map((r) => ({
    id: r.id,
    emp: r.empresa,
    estado: r.estado as SolicitudEstado,
    requiredDate: r.requiredDate,
    lines: (byReq.get(r.id) || []).map((l) => ({
      emp: l.empresa,
      code: l.itemCode,
      name: l.itemName,
      cat: l.categoria,
      qty: l.qty,
      price: l.price,
      total: l.total,
      sug: l.sug,
      alerta: l.alerta,
      just: l.justificacion || "",
      disp: l.disp || 0,
      min: l.min || 0,
      max: l.max || 0,
      ct: l.contable as ContableImputacion,
    })),
  }));
}

export async function previewLine(
  db: Db,
  input: {
    empresa: string;
    itemCode: string;
    qty: number;
    contable?: Partial<ContableImputacion>;
    justificacion?: string;
  },
) {
  const params = await getParams(db);
  const [art] = await db
    .select()
    .from(articulos)
    .where(
      and(
        eq(articulos.empresa, input.empresa),
        eq(articulos.itemCode, input.itemCode),
      ),
    )
    .limit(1);
  if (!art) throw new Error("Artículo no encontrado");

  const [ex] = await db
    .select()
    .from(existencias)
    .where(
      and(
        eq(existencias.empresa, input.empresa),
        eq(existencias.itemCode, input.itemCode),
      ),
    )
    .limit(1);
  const [con] = await db
    .select()
    .from(consumoTrimestral)
    .where(
      and(
        eq(consumoTrimestral.empresa, input.empresa),
        eq(consumoTrimestral.itemCode, input.itemCode),
      ),
    )
    .limit(1);

  const stock = {
    ex: ex?.existencia || 0,
    ped: ex?.enPedido || 0,
    com: ex?.comprometido || 0,
  };
  const consumo = con ? [con.t0, con.t1, con.t2, con.t3] : [0, 0, 0, 0];
  const mm = calcMinMax(consumo, art.leadTimeDias, art.precioProm, params);
  const open = await loadOpenReqs(db);
  const key = `${input.empresa}|${input.itemCode}`;
  const base = baseProy(disponible(stock), abiertasQty(open, key));
  const sug = sugerida(base, mm.min, mm.max);
  const al = alerta(base, input.qty, mm);

  const ctx = await getContableContext(db, input.empresa);
  const cat = ctx.catcta.find((c) => c.categoria === art.categoria);
  const defaultCta = input.contable?.cta || cat?.cuenta6 || cat?.cuenta7 || "";
  const requirePlaca = !!cat?.requierePlaca;
  const ct = contableFrom(
    defaultCta,
    null,
    input.contable || {},
    requirePlaca,
    !!cat?.requiereObra || String(defaultCta).startsWith("1210"),
  );

  const line: LineaSolicitud = {
    emp: input.empresa,
    code: art.itemCode,
    name: art.itemName,
    cat: art.categoria,
    qty: input.qty,
    price: art.precioProm,
    total: +(input.qty * art.precioProm).toFixed(2),
    sug,
    alerta: al.tipo,
    just: input.justificacion || "",
    disp: disponible(stock),
    min: mm.min,
    max: mm.max,
    corp: art.codigoCorporativo || undefined,
    ct,
  };

  return { line, alerta: al, mm, base, consumo, stock, ctaName: ctx.cta };
}

function bad(message: string, status = 400) {
  return Object.assign(new Error(message), { status });
}

function mayus(value: unknown) {
  return String(value || "").trim().toLocaleUpperCase("es");
}

async function buildServiceLine(
  db: Db,
  empresa: string,
  input: {
    descripcion?: string;
    qty?: number;
    price?: number;
    cuenta?: string;
    proyecto?: string;
    d1?: string;
    d2?: string;
    d3?: string;
    d4?: string;
    d5?: string;
    placa?: string;
    obraProc?: string;
    obraEsp?: string;
    depN?: string;
    subN?: string;
    ubiN?: string;
    linN?: string;
    prodN?: string;
    proyN?: string;
  },
): Promise<LineaSolicitud> {
  const descripcion = mayus(input.descripcion);
  const placa = mayus(input.placa);
  const obraProc = mayus(input.obraProc);
  const obraEsp = mayus(input.obraEsp);
  const qty = Number(input.qty);
  const price = Number(input.price);
  const cuenta = String(input.cuenta || "").trim();
  const proyecto = String(input.proyecto || "").trim();
  const d1 = String(input.d1 || "").trim();
  const d2 = String(input.d2 || "").trim();
  const d3 = String(input.d3 || "").trim();
  const d4 = String(input.d4 || "").trim();
  const d5 = String(input.d5 || "").trim();
  if (!descripcion) throw bad("Indique la descripción del servicio");
  if (!(qty > 0)) throw bad("La cantidad del servicio debe ser mayor a cero");
  if (!(price > 0)) throw bad("Indique el precio unitario del servicio");
  if (!cuenta || !proyecto || !d1 || !d2 || !d3 || !d4 || !d5) {
    throw bad("Complete cuenta de mayor, proyecto y las dimensiones del servicio");
  }

  const ctx = await getContableContext(db, empresa);
  const cat = ctx.catcta.find((c) => c.cuenta6 === cuenta || c.cuenta7 === cuenta);
  const ct = contableFrom(
    cuenta,
    [
      "",
      cuenta[0] || "",
      d1,
      d2,
      d3,
      d4,
      d5,
      proyecto,
      mayus(input.depN) || d1,
      mayus(input.subN) || d2,
      mayus(input.ubiN) || d3,
      mayus(input.linN) || d4,
      mayus(input.prodN) || d5,
      mayus(input.proyN) || proyecto,
    ],
    {
      detalle: descripcion,
      placa,
      obraProc,
      obraEsp,
    },
    !!cat?.requierePlaca,
    !!cat?.requiereObra || cuenta.startsWith("1210"),
  );
  if (!ct.ok) throw bad(ct.validacion || "Imputación contable inválida");

  return {
    emp: empresa,
    code: "",
    name: descripcion,
    cat: "Servicio",
    clase: "servicio",
    qty,
    price,
    total: +(qty * price).toFixed(2),
    sug: qty,
    alerta: "Servicio",
    just: "",
    disp: 0,
    min: 0,
    max: 0,
    ct,
  };
}

export async function createSolicitud(
  db: Db,
  user: UserInfo,
  body: {
    clase?: "articulo" | "servicio";
    lines: {
      itemCode?: string;
      qty: number;
      justificacion?: string;
      contable?: Partial<ContableImputacion>;
      descripcion?: string;
      price?: number;
      cuenta?: string;
      proyecto?: string;
      d1?: string;
      d2?: string;
      d3?: string;
      d4?: string;
      d5?: string;
      placa?: string;
      obraProc?: string;
      obraEsp?: string;
      depN?: string;
      subN?: string;
      ubiN?: string;
      linN?: string;
      prodN?: string;
      proyN?: string;
    }[];
    requiredDate: string;
    comentario?: string;
    empresa?: string;
    bodegaCodigo?: string;
    tipoDocumento?: string;
  },
) {
  if (user.rol !== "Solicitante" && user.rol !== "Admin") {
    throw Object.assign(new Error("Solo solicitantes pueden crear"), { status: 403 });
  }
  if (!body.lines?.length) throw Object.assign(new Error("Sin líneas"), { status: 400 });
  if (body.lines.length > MAX_LINEAS_SOLICITUD) {
    throw bad(`Máximo ${MAX_LINEAS_SOLICITUD} líneas por solicitud`);
  }
  const clase = body.clase === "servicio" ? "servicio" : "articulo";

  const empresa =
    user.emp === "TODAS" ? String(body.empresa || "").trim() : user.emp;
  if (!empresa || empresa === "TODAS") {
    throw Object.assign(new Error("Indique la empresa de la solicitud"), {
      status: 400,
    });
  }
  const codigoBodega = String(body.bodegaCodigo || "").trim();
  let bodegaSap = false;
  if (clase === "articulo" && config.gateway.apiKey) {
    const almacenes = await listWarehousesGateway(gatewayCompanyFor(empresa));
    if (!almacenes.some((w) => w.WarehouseCode === codigoBodega)) {
      throw bad("Seleccione una bodega de SAP");
    }
    bodegaSap = true;
  }
  const docMeta = await resolveTransaccion(
    db,
    empresa,
    codigoBodega,
    body.tipoDocumento,
    { bodegaSap },
  );
  const built: LineaSolicitud[] = [];
  for (const l of body.lines) {
    if (clase === "servicio") {
      built.push(await buildServiceLine(db, empresa, l));
      continue;
    }
    const justificacion = mayus(l.justificacion);
    const prev = await previewLine(db, {
      empresa,
      itemCode: String(l.itemCode || ""),
      qty: l.qty,
      justificacion,
      contable: l.contable,
    });
    if (prev.alerta.exige && !justificacion && l.qty !== prev.line.sug) {
      throw Object.assign(
        new Error(`Línea ${l.itemCode}: ${prev.alerta.msg}`),
        { status: 400 },
      );
    }
    if (!prev.line.ct.ok) {
      throw Object.assign(
        new Error(`Línea ${l.itemCode}: imputación contable inválida`),
        { status: 400 },
      );
    }
    built.push({ ...prev.line, just: justificacion || mayus(prev.line.just) });
  }

  const open = await loadOpenReqs(db);
  const { rows: presupRows } = await presupuestoBase(db, empresa);
  const getDisp = (emp: string, cat: string) => {
    const base = presupRows.find((r) => r.empresa === emp && r.categoria === cat);
    const presup = base?.presup || 0;
    const ejec = base?.ejec || 0;
    let comp = 0;
    for (const r of open) {
      if (r.emp !== emp) continue;
      if (!COMPROMETEN.includes(r.estado as SolicitudEstado)) continue;
      for (const ln of r.lines) if (ln.cat === cat) comp += ln.total;
    }
    return presup - ejec - comp;
  };

  const bud = evalBudget(empresa, built, getDisp);
  const matriz = await getMatriz(db);
  const rutaBase = rutaDe(matriz, bud.total, bud.dentro);
  const defs = await listNiveles(db);
  const activos = new Set(defs.filter((d) => d.activo).map((d) => d.codigo));
  const ruta = {
    ...rutaBase,
    niveles: rutaConNivelesActivos(rutaBase.niveles, activos),
  };
  const steps = cadenaNiveles(ruta.niveles);
  const docNum = await allocateDocumentNumber(
    db,
    empresa,
    docMeta.tipo,
    docMeta.bodega,
  );
  const doc = { ...docMeta, docNum };

  const n = await nextSeq(db, "req");
  const id = `SC-${new Date().getFullYear()}-${pad(n, 4)}`;
  let estado: SolicitudEstado = steps[0] ? estadoPendiente(steps[0]) : "Aprobada";
  const logs: { user: string; accion: string; detalle: string }[] = [
    {
      user: "Sistema",
      accion: "Validación presupuesto",
      detalle: bud.dentro
        ? "Dentro de presupuesto"
        : `Fuera de presupuesto · ${ruta.regla}`,
    },
  ];

  if (!steps.length) {
    estado = "Aprobada";
    logs.push({
      user: "Sistema",
      accion: "Aprobación automática",
      detalle: "Dentro de presupuesto: pasa directo a Bodega",
    });
  } else {
    const primero = defs.find((d) => d.codigo === steps[0]);
    logs.push({
      user: "Sistema",
      accion: estado,
      detalle: primero?.descripcion || `Enviada a ${primero?.nombre || steps[0]}`,
    });
  }

  await db.insert(solicitudes).values({
    id,
    empresa,
    solicitanteId: user.id,
    solicitanteNombre: user.nombre,
    estado,
    total: +bud.total.toFixed(2),
    dentroPresupuesto: bud.dentro,
    ruta,
    bud,
    requiredDate: body.requiredDate,
    comentario: mayus(body.comentario),
    clase,
    bodegaCodigo: doc.bodega,
    tipoDocumento: doc.tipo,
    docNum: doc.docNum,
    companyDb: doc.companyDb,
    approvedAt: estado === "Aprobada" ? new Date() : null,
  });

  await db.insert(solicitudLineas).values(
    built.map((l) => ({
      solicitudId: id,
      empresa: l.emp,
      itemCode: l.code,
      itemName: l.name,
      categoria: l.cat,
      qty: l.qty,
      price: l.price,
      total: l.total,
      sug: l.sug,
      alerta: l.alerta,
      justificacion: l.just,
      disp: l.disp,
      min: l.min,
      max: l.max,
      contable: l.ct,
    })),
  );

  await db.insert(bitacora).values(
    logs.map((l) => ({
      solicitudId: id,
      userName: l.user,
      accion: l.accion,
      detalle: l.detalle,
    })),
  );

  await db.insert(bitacora).values({
    solicitudId: id,
    userName: user.nombre,
    accion: "Creó solicitud",
    detalle: `${built.length} línea(s) · ${clase} · ${ruta.regla} · ${doc.tipo} ${doc.docNum} · bodega ${doc.bodega}`,
  });

  return getSolicitud(db, id);
}

export async function getSolicitud(db: Db, id: string) {
  const [req] = await db.select().from(solicitudes).where(eq(solicitudes.id, id)).limit(1);
  if (!req) return null;
  const lines = await db
    .select()
    .from(solicitudLineas)
    .where(eq(solicitudLineas.solicitudId, id));
  const bit = await db
    .select()
    .from(bitacora)
    .where(eq(bitacora.solicitudId, id))
    .orderBy(bitacora.ts);
  return {
    ...req,
    lines: lines.map((l) => ({
      emp: l.empresa,
      code: l.itemCode,
      name: l.itemName,
      cat: l.categoria,
      qty: l.qty,
      price: l.price,
      total: l.total,
      sug: l.sug,
      alerta: l.alerta,
      just: l.justificacion || "",
      disp: l.disp || 0,
      min: l.min || 0,
      max: l.max || 0,
      clase: (req.clase === "servicio" ? "servicio" : "articulo") as ClaseSolicitud,
      ct: l.contable as ContableImputacion,
    })),
    bit: bit.map((b) => ({
      ts: b.ts?.toISOString() || "",
      user: b.userName,
      accion: b.accion,
      detalle: b.detalle || "",
    })),
  };
}

async function solicitantesDe(db: Db, aprobadorId: string) {
  const rows = await db
    .select({ id: aprobadorSolicitantes.solicitanteId })
    .from(aprobadorSolicitantes)
    .where(eq(aprobadorSolicitantes.aprobadorId, aprobadorId));
  return new Set(rows.map((r) => r.id));
}

/** N1 solo autoriza solicitudes de los usuarios que el administrador le asignó. */
async function cubreSolicitante(db: Db, user: UserInfo, solicitanteId: string) {
  if (user.rol !== "Aprobador N1") return true;
  const ids = await solicitantesDe(db, user.id);
  return ids.has(solicitanteId);
}

export async function listSolicitudes(
  db: Db,
  user: UserInfo,
  filter?: { mine?: boolean; estado?: string },
) {
  let rows = await db.select().from(solicitudes).orderBy(desc(solicitudes.createdAt));
  if (filter?.mine) rows = rows.filter((r) => r.solicitanteId === user.id);
  if (filter?.estado) rows = rows.filter((r) => r.estado === filter.estado);

  const codigoRol = codigoDeRol(user.rol);
  if (codigoRol) {
    const defs = await listNiveles(db);
    const cfg = defs.find((d) => d.codigo === codigoRol);
    if (codigoRol === "N1") {
      const ids = await solicitantesDe(db, user.id);
      rows = rows.filter((r) => ids.has(r.solicitanteId));
    } else {
      const alcance = cfg?.alcance ?? "todas";
      if (alcance === "empresa" && user.emp !== "TODAS") {
        rows = rows.filter((r) => r.empresa === user.emp);
      }
    }
  }
  if (user.rol === "Solicitante") {
    rows = rows.filter((r) => r.solicitanteId === user.id || r.empresa === user.emp);
  }
  return rows;
}

export async function pendientes(db: Db, user: UserInfo) {
  const rows = await db.select().from(solicitudes).orderBy(desc(solicitudes.createdAt));
  const defs = await listNiveles(db);
  const asignados = user.rol === "Aprobador N1" ? await solicitantesDe(db, user.id) : null;
  const filtered = rows.filter((r) => {
    if (user.rol === "Admin") return nivelDeEstado(r.estado) !== null;
    if (
      !canApprove(
        { estado: r.estado as SolicitudEstado, emp: r.empresa },
        user,
        defs,
      )
    ) {
      return false;
    }
    if (asignados && !asignados.has(r.solicitanteId)) return false;
    return true;
  });
  const out = [];
  for (const r of filtered) {
    const full = await getSolicitud(db, r.id);
    if (full) out.push(full);
  }
  return out;
}

export async function historialAprobador(db: Db, user: UserInfo) {
  const tag = codigoDeRol(user.rol);
  const bits = await db.select().from(bitacora);
  const ids = new Set(
    bits
      .filter(
        (b) =>
          b.userName === user.nombre &&
          /^(Aprobó|Rechazó)/.test(b.accion) &&
          (tag ? b.accion.includes(tag) : user.rol === "Admin"),
      )
      .map((b) => b.solicitudId),
  );
  const out = [];
  for (const id of ids) {
    const full = await getSolicitud(db, id);
    if (full) out.push(full);
  }
  return out;
}

export async function aprobarSolicitud(
  db: Db,
  user: UserInfo,
  id: string,
  comentario?: string,
) {
  const req = await getSolicitud(db, id);
  if (!req) throw Object.assign(new Error("No encontrada"), { status: 404 });
  const nivel = nivelDeEstado(req.estado);
  if (!nivel) {
    throw Object.assign(new Error("La solicitud no está pendiente de aprobación"), {
      status: 400,
    });
  }
  const defs = await listNiveles(db);
  const mini = { estado: req.estado as SolicitudEstado, emp: req.empresa };
  if (!canApprove(mini, user, defs) && user.rol !== "Admin") {
    throw Object.assign(new Error("No puede aprobar esta solicitud"), { status: 403 });
  }
  if (!(await cubreSolicitante(db, user, req.solicitanteId))) {
    throw Object.assign(new Error("Este aprobador no está asignado a ese solicitante"), {
      status: 403,
    });
  }
  const ruta = req.ruta as { niveles: string; regla: string };
  const next =
    nivel === "N1"
      ? "Aprobada"
      : nextEstadoAfterApprove(req.estado as SolicitudEstado, ruta.niveles);

  await db
    .update(solicitudes)
    .set({
      estado: next,
      approvedAt: next === "Aprobada" ? new Date() : req.approvedAt,
    })
    .where(eq(solicitudes.id, id));

  await db.insert(bitacora).values({
    solicitudId: id,
    userName: user.nombre,
    accion: `Aprobó ${nivel}`,
    detalle: mayus(comentario),
  });

  const siguiente = nivelDeEstado(next);
  if (siguiente) {
    const nombre = defs.find((d) => d.codigo === siguiente)?.nombre || siguiente;
    await db.insert(bitacora).values({
      solicitudId: id,
      userName: "Sistema",
      accion: `Escalamiento a ${siguiente}`,
      detalle: `Pasa a ${nombre}`,
    });
  }

  return getSolicitud(db, id);
}

export async function rechazarSolicitud(
  db: Db,
  user: UserInfo,
  id: string,
  comentario: string,
) {
  const motivo = mayus(comentario);
  if (!motivo) {
    throw Object.assign(new Error("Rechazar exige un comentario"), { status: 400 });
  }
  const req = await getSolicitud(db, id);
  if (!req) throw Object.assign(new Error("No encontrada"), { status: 404 });
  const nivel = nivelDeEstado(req.estado);
  if (!nivel) {
    throw Object.assign(new Error("La solicitud no está pendiente de aprobación"), {
      status: 400,
    });
  }
  const defs = await listNiveles(db);
  const mini = { estado: req.estado as SolicitudEstado, emp: req.empresa };
  if (!canApprove(mini, user, defs) && user.rol !== "Admin") {
    throw Object.assign(new Error("No puede rechazar esta solicitud"), { status: 403 });
  }
  if (!(await cubreSolicitante(db, user, req.solicitanteId))) {
    throw Object.assign(new Error("Este aprobador no está asignado a ese solicitante"), {
      status: 403,
    });
  }
  await db
    .update(solicitudes)
    .set({ estado: "Rechazada" })
    .where(eq(solicitudes.id, id));
  await db.insert(bitacora).values({
    solicitudId: id,
    userName: user.nombre,
    accion: `Rechazó ${nivel}`,
    detalle: motivo,
  });
  return getSolicitud(db, id);
}

export async function listAprobadas(db: Db) {
  const rows = await db
    .select()
    .from(solicitudes)
    .where(eq(solicitudes.estado, "Aprobada"))
    .orderBy(desc(solicitudes.createdAt));
  const out = [];
  for (const r of rows) {
    const full = await getSolicitud(db, r.id);
    if (full) out.push(full);
  }
  return out;
}

export async function enviarASAP(
  db: Db,
  sap: SapProvider,
  user: UserInfo,
  ids: string[],
) {
  if (!ids.length) throw Object.assign(new Error("Sin solicitudes"), { status: 400 });
  const reqs = [];
  for (const id of ids) {
    const r = await getSolicitud(db, id);
    if (!r || r.estado !== "Aprobada") {
      throw Object.assign(new Error(`Solicitud ${id} no está Aprobada`), {
        status: 400,
      });
    }
    reqs.push({
      id: r.id,
      emp: r.empresa,
      bodega: r.bodegaCodigo,
      tipoDocumento: r.tipoDocumento,
      docNum: r.docNum || "",
      companyDb: r.companyDb || "",
      sapIdempotencyKey: r.sapIdempotencyKey || "",
      solicitanteId: r.solicitanteId,
      estado: r.estado,
      bit: r.bit,
      requiredDate: r.requiredDate,
      lines: r.lines.map((l) => ({
        ...l,
        clase: r.clase === "servicio" ? ("servicio" as const) : ("articulo" as const),
      })),
    });
  }

  const empRows = await db.select().from(empresas);
  const bodRows = await db.select().from(bodegas);
  const tipoRows = await db.select().from(tiposDocumento);
  const companyDbByEmpresa: Record<string, string> = {};
  for (const e of empRows) {
    companyDbByEmpresa[e.codigo] = e.companyDb || config.sap.companyDb;
  }

  const cons = consolidar(
    reqs.map((r) => {
      const bod = bodRows.find(
        (b) => b.empresa === r.emp && b.codigo === r.bodega && b.activo,
      );
      const tipo = tipoRows.find((t) => t.codigo === r.tipoDocumento);
      return {
        ...r,
        warehouseCode: bod?.warehouseCode || r.bodega || r.emp,
        companyDb: r.companyDb || companyDbByEmpresa[r.emp] || "",
        objetoSap: tipo?.objetoSap || "PurchaseRequests",
      };
    }),
  );
  const ctx = await getContableContext(db, reqs[0].emp);
  const ctaName = new Map(Object.entries(ctx.cta));
  const rows = filasPost(cons, user.nombre, "Consolidado bodega", ctaName);
  const groups = new Map<string, SolicitudPostRow[]>();
  for (const row of rows) {
    const key = [
      row.Empresa,
      row.WarehouseCode,
      row.DocNum || "",
      row.ObjetoSap || "PurchaseRequests",
      row.DocType || "",
    ].join("|");
    const list = groups.get(key) || [];
    list.push(row);
    groups.set(key, list);
  }

  const docNums: Record<string, string> = {};
  const documents: {
    empresa: string;
    bodega: string;
    tipoDocumento: string;
    docNum: string;
    sapDocNum: string;
    companyDb: string;
    origenes: string[];
  }[] = [];
  const errores: string[] = [];
  let lastGateway: GatewayError | null = null;
  const porId = new Map(reqs.map((r) => [r.id, r]));

  for (const group of groups.values()) {
    const head = group[0];
    const origenes = [
      ...new Set(
        group.flatMap((row) =>
          row.SolicitudesOrigen.split(",")
            .map((s) => s.trim())
            .filter(Boolean),
        ),
      ),
    ];
    const etiqueta = origenes.join(", ") || head.Empresa;
    const servicio = head.DocType === "dDocument_Service";
    const warehouse = (head.WarehouseCode || "").slice(0, 8);
    if (!servicio && !warehouse) {
      errores.push(`${etiqueta}: la solicitud no tiene bodega para SAP`);
      continue;
    }

    const claves = [
      ...new Set(origenes.map((id) => porId.get(id)?.sapIdempotencyKey || "").filter(Boolean)),
    ];
    const idem = claves.length === 1 ? claves[0] : randomUUID();
    if (claves.length !== 1) {
      await db
        .update(solicitudes)
        .set({ sapIdempotencyKey: idem })
        .where(inArray(solicitudes.id, origenes));
      for (const id of origenes) {
        const actual = porId.get(id);
        if (actual) actual.sapIdempotencyKey = idem;
      }
    }

    const requiredDate =
      group
        .map((row) => String(row.RequiredDate || "").slice(0, 10))
        .filter(Boolean)
        .sort()[0] || hoyGuatemala();
    const company = gatewayCompanyFor(head.Empresa);
    const quienes = await quienesEnSap(
      db,
      origenes
        .map((id) => porId.get(id))
        .filter((r): r is NonNullable<typeof r> => !!r),
      user,
    );
    const cuentas = await cuentasParaSap(
      company,
      group.map((row) => row.AccountCode),
    );
    const body = documentoPurchaseRequest({
      servicio,
      docDate: head.DocDate || hoyGuatemala(),
      requiredDate,
      comments: `Consolidado bodega · ${origenes.join(", ")}`,
      externalRef: origenes.join(","),
      warehouse,
      dominio: quienes.dominio,
      autorizacion: quienes.autorizacion,
      lines: group.map((row) => ({
        code: row.ItemCode,
        name: row.ItemDescription,
        qty: row.Quantity,
        price: row.UnitPrice_Q,
        ct: {
          ...imputacionDeFila(row),
          cta: cuentas.get(String(row.AccountCode || "").trim()) || row.AccountCode,
        },
      })),
    });

    let doc;
    try {
      doc = await postPurchaseRequest(company, body, idem);
      if (!doc.docNum || !doc.docDate || !doc.docTime) {
        try {
          const leido = await getPurchaseRequest(company, doc);
          if (leido) doc = { ...doc, ...leido, docNum: leido.docNum || doc.docNum };
        } catch {
          /* El número ya quedó creado; la fecha se completa en seguimiento. */
        }
      }
    } catch (e) {
      if (e instanceof GatewayError) lastGateway = e;
      errores.push(`${etiqueta}: ${(e as Error).message}`);
      continue;
    }
    if (!doc.docNum) {
      errores.push(`${etiqueta}: SAP no devolvió el número de solicitud de pedido`);
      continue;
    }

    for (const id of origenes) {
      const r = porId.get(id);
      await db
        .update(solicitudes)
        .set({
          estado: "Enviada a SAP",
          docNum: r?.docNum || doc.docNum,
          sapDocNum: doc.docNum,
          sapDocEntry: doc.docEntry,
          sapDocDate: doc.docDate || null,
          sapDocTime: doc.docTime || null,
          companyDb: r?.companyDb || companyDbByEmpresa[head.Empresa] || company,
          sentAt: new Date(),
        })
        .where(eq(solicitudes.id, id));
      await db.insert(bitacora).values({
        solicitudId: id,
        userName: user.nombre,
        accion: "Enviada a SAP",
        detalle: [
          r?.tipoDocumento,
          `Solicitud de pedido ${doc.docNum}`,
          r?.bodega ? `bodega ${r.bodega}` : "",
          `X-Company ${company}`,
          doc.docDate ? `creada en SAP ${doc.docDate}${doc.docTime ? ` ${doc.docTime}` : ""}` : "",
        ]
          .filter(Boolean)
          .join(" · "),
      });
    }
    for (const row of group) {
      row.DocNum = doc.docNum;
      await db.insert(sapPostLines).values({
        docNum: doc.docNum,
        empresa: row.Empresa,
        bodegaCodigo: row.Bodega || row.WarehouseCode,
        tipoDocumento: row.TipoDocumento || "",
        numeroDocumento: doc.docNum,
        companyDb: company,
        payload: row,
      });
    }
    docNums[head.Empresa] = docNums[head.Empresa]
      ? `${docNums[head.Empresa]}, ${doc.docNum}`
      : doc.docNum;
    documents.push({
      empresa: head.Empresa,
      bodega: head.Bodega || head.WarehouseCode,
      tipoDocumento: head.TipoDocumento || "",
      docNum: doc.docNum,
      sapDocNum: doc.docNum,
      companyDb: company,
      origenes,
    });
  }

  if (!documents.length) {
    if (lastGateway && errores.length === 1) throw lastGateway;
    throw Object.assign(new Error(errores.join(" · ") || "SAP no confirmó la solicitud de pedido"), {
      status: lastGateway?.status || 502,
    });
  }

  return { ok: true, docNums, documents, rows, consolidado: cons, errores };
}

function imputacionDeFila(row: SolicitudPostRow): ContableImputacion {
  return {
    cta: row.AccountCode,
    d1: row.CostingCode,
    d2: row.CostingCode2,
    d3: row.CostingCode3,
    d4: row.CostingCode4,
    d5: row.CostingCode5,
    proy: row.ProjectCode,
    depN: "",
    subN: "",
    ubiN: "",
    linN: "",
    prodN: "",
    proyN: "",
    detalle: row.DetalleCompra,
    placa: row.PlacaVehiculo,
    obraProc: row.ObraEnProceso,
    obraEsp: row.NoObraEspecifica,
    tipoDoc: row.TipoDocRespaldo,
    ok: true,
    validacion: row.Validacion,
  };
}

function hoyGuatemala() {
  return new Date().toLocaleDateString("en-CA", { timeZone: "America/Guatemala" });
}

async function cuentasParaSap(company: string, codigos: string[]) {
  const mapa = new Map<string, string>();
  for (const codigo of codigos) {
    const texto = String(codigo || "").trim();
    if (!texto || mapa.has(texto)) continue;
    mapa.set(texto, await cuentaSapParaEnvio(company, texto));
  }
  return mapa;
}

function camposLinea(ct: ContableImputacion) {
  const par = (key: string, value: string) => {
    const texto = String(value || "").trim();
    return texto ? { [key]: texto } : {};
  };
  return {
    ...par("AccountCode", ct.cta),
    ...par("ProjectCode", ct.proy),
    ...par("CostingCode", ct.d1),
    ...par("CostingCode2", ct.d2),
    ...par("CostingCode3", ct.d3),
    ...par("CostingCode4", ct.d4),
    ...par("CostingCode5", ct.d5),
  };
}

/** Texto libre de la línea. SAP limita FreeText a 100 caracteres. */
function textoLibre(l: { just?: string; ct: ContableImputacion }) {
  const ct = l.ct;
  return [
    ct.detalle,
    l.just,
    ct.placa ? `Placa ${ct.placa}` : "",
    ct.obraProc ? `Obra ${ct.obraProc}` : "",
    ct.obraEsp ? `Obra específica ${ct.obraEsp}` : "",
    ct.tipoDoc ? `Respaldo ${ct.tipoDoc}` : "",
  ]
    .map((s) => String(s || "").trim())
    .filter(Boolean)
    .join(" · ")
    .slice(0, 100);
}

/**
 * Documento de SAP B1 Service Layer: entidad PurchaseRequests.
 * En la cabecera la fecha requerida se llama RequriedDate (así está en SAP).
 */
function usuarioDominio(email?: string | null) {
  const local = String(email || "").trim().toLowerCase().split("@")[0];
  return local.slice(0, 100);
}

function textoSap(valores: string[]) {
  return [...new Set(valores.map((v) => v.trim()).filter(Boolean))].join(", ").slice(0, 100);
}

/** Usuario de dominio del solicitante y nombre de quien autorizó en PideJusto. */
async function quienesEnSap(
  db: Db,
  origenes: {
    solicitanteId: string;
    estado: string;
    bit: { accion: string; user: string }[];
  }[],
  actual: UserInfo,
) {
  const ids = [...new Set(origenes.map((o) => o.solicitanteId).filter(Boolean))];
  const cuentas = ids.length
    ? await db
        .select({ id: users.id, email: users.email })
        .from(users)
        .where(inArray(users.id, ids))
    : [];
  const correo = new Map(cuentas.map((c) => [c.id, c.email]));
  const dominio = textoSap(origenes.map((o) => usuarioDominio(correo.get(o.solicitanteId))));
  const autorizacion = textoSap(
    origenes.flatMap((o) => {
      const deBitacora = o.bit
        .filter((b) => b.accion.startsWith("Aprobó"))
        .map((b) => b.user);
      const autorizaAhora =
        o.estado.startsWith("Pendiente") &&
        (actual.rol === "Admin" || actual.rol.startsWith("Aprobador"))
          ? [actual.nombre]
          : [];
      return [...deBitacora, ...autorizaAhora];
    }),
  );
  return { dominio, autorizacion };
}

function documentoPurchaseRequest(input: {
  servicio: boolean;
  docDate: string;
  requiredDate: string;
  comments: string;
  externalRef: string;
  warehouse: string;
  dominio?: string;
  autorizacion?: string;
  lines: { code: string; name: string; qty: number; price: number; just?: string; ct: ContableImputacion }[];
}): Record<string, unknown> {
  return {
    DocType: input.servicio ? "dDocument_Service" : "dDocument_Items",
    DocDate: input.docDate,
    DocDueDate: input.requiredDate,
    RequriedDate: input.requiredDate,
    // ...(input.dominio ? { U_usuario: input.dominio } : {}),
    // ...(input.dominio ? { U_solicitado: input.dominio } : {}),
    // ...(input.autorizacion ? { U_AUTORIZACION: input.autorizacion } : {}),
    Comments: input.comments.slice(0, 254),
    NumAtCard: input.externalRef.slice(0, 100),
    DocumentLines: input.lines.map((l) => {
      const libre = textoLibre(l);
      const line: Record<string, unknown> = {
        Quantity: l.qty,
        RequiredDate: input.requiredDate,
        ...camposLinea(l.ct),
        ...(libre ? { FreeText: libre } : {}),
      };
      if (input.servicio) {
        line.ItemDescription = l.name.slice(0, 100);
        line.UnitPrice = l.price || 0;
      } else {
        line.ItemCode = l.code.trim();
        line.WarehouseCode = input.warehouse;
        if (l.price > 0) line.UnitPrice = l.price;
      }
      return line;
    }),
  };
}

export async function enviarSolicitudSap(db: Db, user: UserInfo, id: string) {
  const req = await getSolicitud(db, id);
  if (!req) throw Object.assign(new Error("No encontrada"), { status: 404 });
  if (req.sapDocNum) return req;
  const estado = req.estado as SolicitudEstado;
  if (estado === "Rechazada" || estado === "Enviada a SAP") {
    throw Object.assign(new Error("La solicitud no se puede enviar a SAP"), { status: 400 });
  }
  const defs = await listNiveles(db);
  const mini = { estado, emp: req.empresa };
  const puede =
    user.rol === "Admin" ||
    (canApprove(mini, user, defs) && (await cubreSolicitante(db, user, req.solicitanteId)));
  if (!puede && estado !== "Aprobada") {
    throw Object.assign(new Error("No puede enviar esta solicitud a SAP"), { status: 403 });
  }
  if (!req.lines.length) throw bad("La solicitud no tiene líneas");
  if (req.lines.some((l) => !(Number(l.qty) > 0))) {
    throw bad("Cada línea debe tener cantidad mayor que cero");
  }

  const [bodega] = await db
    .select()
    .from(bodegas)
    .where(and(eq(bodegas.empresa, req.empresa), eq(bodegas.codigo, req.bodegaCodigo)))
    .limit(1);
  const warehouse = (bodega?.warehouseCode || req.bodegaCodigo || "").slice(0, 8);
  const servicio = req.clase === "servicio" || req.lines.every((l) => !l.code);
  if (!servicio && !warehouse) throw bad("La solicitud no tiene bodega para SAP");

  const company = gatewayCompanyFor(req.empresa);
  let idem = req.sapIdempotencyKey || "";
  if (!idem) {
    idem = randomUUID();
    await db
      .update(solicitudes)
      .set({ sapIdempotencyKey: idem })
      .where(eq(solicitudes.id, id));
  }

  const requiredDate = String(req.requiredDate || hoyGuatemala()).slice(0, 10);
  const comments = [`PideJusto ${req.id}`, req.solicitanteNombre, req.comentario]
    .map((s) => String(s || "").trim())
    .filter(Boolean)
    .join(" · ");
  const quienes = await quienesEnSap(
    db,
    [{ solicitanteId: req.solicitanteId, estado, bit: req.bit }],
    user,
  );
  const cuentas = await cuentasParaSap(
    company,
    req.lines.map((l) => String(l.ct?.cta || "")),
  );
  const body = documentoPurchaseRequest({
    servicio,
    docDate: hoyGuatemala(),
    requiredDate,
    comments,
    externalRef: req.id,
    warehouse,
    dominio: quienes.dominio,
    autorizacion: quienes.autorizacion,
    lines: req.lines.map((l) => ({
      code: l.code,
      name: l.name,
      qty: l.qty,
      price: l.price,
      just: l.just,
      ct: {
        ...(l.ct as ContableImputacion),
        cta: cuentas.get(String(l.ct?.cta || "").trim()) || String(l.ct?.cta || ""),
      },
    })),
  });

  let doc = await postPurchaseRequest(company, body, idem);
  if (!doc.docNum || !doc.docDate || !doc.docTime) {
    try {
      const leido = await getPurchaseRequest(company, doc);
      if (leido) doc = { ...doc, ...leido, docNum: leido.docNum || doc.docNum };
    } catch {
      /* El número ya quedó creado; la fecha se completa en seguimiento. */
    }
  }
  if (!doc.docNum) throw bad("SAP no devolvió el número de solicitud de pedido");

  const nivel = nivelDeEstado(estado);
  await db
    .update(solicitudes)
    .set({
      estado: "Enviada a SAP",
      sapDocNum: doc.docNum,
      sapDocEntry: doc.docEntry,
      sapDocDate: doc.docDate || null,
      sapDocTime: doc.docTime || null,
      approvedAt: req.approvedAt ? new Date(req.approvedAt) : new Date(),
      sentAt: new Date(),
    })
    .where(eq(solicitudes.id, id));

  if (nivel) {
    await db.insert(bitacora).values({
      solicitudId: id,
      userName: user.nombre,
      accion: `Aprobó ${nivel}`,
      detalle: "Enviada a SAP",
    });
  }
  await db.insert(bitacora).values({
    solicitudId: id,
    userName: user.nombre,
    accion: "Enviada a SAP",
    detalle: [
      `Solicitud de pedido ${doc.docNum}`,
      doc.docDate ? `creada en SAP ${doc.docDate}${doc.docTime ? ` ${doc.docTime}` : ""}` : "",
    ]
      .filter(Boolean)
      .join(" · "),
  });

  return getSolicitud(db, id);
}

export async function consultarSolicitudSap(db: Db, id: string) {
  const req = await getSolicitud(db, id);
  if (!req) throw Object.assign(new Error("No encontrada"), { status: 404 });
  if (!req.sapDocNum && !req.sapDocEntry) return req;

  const company = gatewayCompanyFor(req.empresa);
  const pedido = await getPurchaseRequest(company, {
    docEntry: req.sapDocEntry,
    docNum: req.sapDocNum,
  });
  const entry = pedido?.docEntry || req.sapDocEntry || null;
  const orden = entry ? await getOrdenCompraDePedido(company, entry) : null;

  await db
    .update(solicitudes)
    .set({
      sapDocNum: pedido?.docNum || req.sapDocNum,
      sapDocEntry: entry,
      sapDocDate: pedido?.docDate || req.sapDocDate || null,
      sapDocTime: pedido?.docTime || req.sapDocTime || null,
      ordenCompraNum: orden?.docNum || req.ordenCompraNum || null,
      ordenCompraFecha: orden?.docDate || req.ordenCompraFecha || null,
      ordenCompraHora: orden?.docTime || req.ordenCompraHora || null,
      ordenCompraUsuario: orden?.creador || req.ordenCompraUsuario || null,
    })
    .where(eq(solicitudes.id, id));

  return getSolicitud(db, id);
}

/** Consulta en SAP solo las solicitudes visibles que aún no tienen orden de compra. */
export async function consultarOrdenesPendientes(db: Db, user: UserInfo) {
  const visibles = await listSolicitudes(db, user);
  const pendientes = visibles.filter(
    (r) => (r.sapDocEntry || r.sapDocNum) && !String(r.ordenCompraNum || "").trim(),
  );
  if (!pendientes.length) return { consultadas: 0, actualizadas: 0, aviso: "" };

  for (const r of pendientes) {
    if (r.sapDocEntry) continue;
    const pedido = await getPurchaseRequest(gatewayCompanyFor(r.empresa), {
      docNum: r.sapDocNum,
    });
    if (!pedido?.docEntry) continue;
    r.sapDocEntry = pedido.docEntry;
    await db
      .update(solicitudes)
      .set({
        sapDocEntry: pedido.docEntry,
        sapDocNum: pedido.docNum || r.sapDocNum,
        sapDocDate: pedido.docDate || r.sapDocDate,
        sapDocTime: pedido.docTime || r.sapDocTime,
      })
      .where(eq(solicitudes.id, r.id));
  }

  const grupos = new Map<string, typeof pendientes>();
  for (const r of pendientes) {
    if (!r.sapDocEntry) continue;
    const company = gatewayCompanyFor(r.empresa);
    const list = grupos.get(company) || [];
    list.push(r);
    grupos.set(company, list);
  }

  let actualizadas = 0;
  const avisos: string[] = [];
  for (const [company, rows] of grupos) {
    const desde = rows
      .map((r) => String(r.sapDocDate || "").slice(0, 10))
      .filter((fecha) => /^\d{4}-\d{2}-\d{2}$/.test(fecha))
      .sort()[0];
    const { ordenes, aviso } = await buscarOrdenesDePedidos(
      company,
      rows.map((r) => r.sapDocEntry || 0),
      desde,
    );
    if (aviso) avisos.push(aviso);
    for (const r of rows) {
      const orden = ordenes.find((o) => o.baseEntries.includes(r.sapDocEntry || 0));
      if (!orden?.docNum) continue;
      await db
        .update(solicitudes)
        .set({
          ordenCompraNum: orden.docNum,
          ordenCompraFecha: orden.docDate || null,
          ordenCompraHora: orden.docTime || null,
          ordenCompraUsuario: orden.creador || null,
        })
        .where(eq(solicitudes.id, r.id));
      actualizadas += 1;
    }
  }

  return {
    consultadas: pendientes.length,
    actualizadas,
    aviso: [...new Set(avisos)].join(" "),
  };
}

export async function metricas(db: Db) {
  const all = await db.select().from(solicitudes);
  const byEstado: Record<string, number> = {};
  let tiempoSum = 0;
  let tiempoN = 0;
  let sobreEv = 0;
  let conPres = 0;
  for (const r of all) {
    byEstado[r.estado] = (byEstado[r.estado] || 0) + 1;
    if (r.dentroPresupuesto) conPres++;
    if (r.sentAt && r.createdAt) {
      tiempoSum += r.sentAt.getTime() - r.createdAt.getTime();
      tiempoN++;
    }
  }
  void sobreEv;
  return {
    byEstado,
    pctPresupuesto: all.length ? (conPres / all.length) * 100 : 100,
    tiempoPromedioMs: tiempoN ? tiempoSum / tiempoN : null,
    total: all.length,
  };
}
