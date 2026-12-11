import { Aleatorio } from '@/utiles/aleatorio';
import { competicion, SOLO_RELLENO, TODAS } from './competiciones';
import { cuandoCambienLosDatos, equiposImportados, partidosDelEquipoEnTodas } from './importado';
import {
  normalSobre,
  precioDe,
  probMercadoEquipo,
  probMercadoJugador,
  probMercadoSiNo,
} from './mercado';
import { temporada } from './motor';
import type { Equipo, Familia, Partido, Pick, RegistroJugador } from './tipos';

/**
 * Fabrica de picks. Para cada partido que aun no ha terminado busca metricas
 * en las que el sujeto (jugador, equipo o partido) viene batiendo una linea de
 * forma sistematica, y la convierte en una tarjeta con su tasa de acierto real
 * medida sobre los registros, su cuota y la ventaja frente al mercado.
 */

// --------------------------------------------------------------- utilidades

/** Coma decimal, que es como escribe los promedios la app. */
export function coma(n: number, decimales = 1): string {
  return n.toFixed(decimales).replace('.', ',');
}

/** Punto decimal, que es como se escriben las lineas de los mercados. */
export function linea(n: number): string {
  return Number.isInteger(n) ? `${n}.0` : n.toFixed(1);
}

function fechaCorta(iso: string): string {
  const d = new Date(iso);
  const hoy = new Date();
  const manana = new Date(hoy.getTime() + 86400000);
  const hora = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const mismoDia = (a: Date, b: Date) =>
    a.getDate() === b.getDate() && a.getMonth() === b.getMonth() && a.getFullYear() === b.getFullYear();
  if (mismoDia(d, hoy)) return `Hoy ${hora}`;
  if (mismoDia(d, manana)) return `Mañana ${hora}`;
  const dias = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb'];
  return `${dias[d.getDay()]} ${d.getDate()}/${d.getMonth() + 1} ${hora}`;
}

/**
 * Fuerza de cada equipo, por identificador, de todas las competiciones.
 *
 * El historial de un equipo cruza competiciones —un club de Serie A juega
 * Coppa contra uno de Serie B— y el rival de cada partido puede no estar en la
 * temporada que se está mirando. Por eso el índice es global.
 */
let FUERZAS: Map<string, number> | null = null;
cuandoCambienLosDatos(() => {
  FUERZAS = null;
});

function fuerzaDe(equipoId: string): number | null {
  if (!FUERZAS) {
    FUERZAS = new Map();
    for (const e of equiposImportados()) FUERZAS.set(e.id, e.fuerza);
  }
  return FUERZAS.get(equipoId) ?? null;
}

/**
 * Cuánto vale cada partido del historial para predecir el de hoy.
 *
 * ── El problema ─────────────────────────────────────────────────────────────
 *
 * Contar "8 de sus últimos 10" trata todos los partidos como si fueran el
 * mismo. No lo son. El Sassuolo hizo pocos remates en sus últimos diez porque
 * jugaba contra Juventus, Inter y Milan, que le disputan el balón. Hoy juega
 * contra el Cesena, de Serie B, que se encierra atrás y le deja rematar a
 * placer. Ese 8 de 10 es un dato cierto sobre una situación que no se parece a
 * la de hoy: el número está bien y la conclusión está mal.
 *
 * ── Lo que se hace ──────────────────────────────────────────────────────────
 *
 * Pesar cada partido por lo que se parezca su rival al de hoy. Si hoy juega
 * contra uno flojo, mandan los partidos anteriores contra rivales flojos. No
 * se inventa ningún factor de corrección: se usa lo que el propio equipo hizo
 * en circunstancias parecidas, que es el único dato honesto que hay.
 *
 * La campana es ancha —15 puntos de fuerza— a propósito. Estrecha dejaría dos
 * partidos decidiéndolo todo, y dos partidos no son una muestra.
 */
function pesoPorRival(fuerzaRival: number | null, fuerzaHoy: number | null): number {
  if (fuerzaRival === null || fuerzaHoy === null) return 1;
  const dif = fuerzaRival - fuerzaHoy;
  return Math.exp(-(dif * dif) / (2 * 15 * 15));
}

/**
 * Un partido contra el mismo rival vale por tres.
 *
 * Parecerse en fuerza es una aproximación; haberse enfrentado de verdad es el
 * dato. Dos equipos con la misma puntuación pueden jugar de forma opuesta
 * —uno se encierra y otro presiona arriba— y eso no lo captura ningún número
 * de fuerza. Si el Sassuolo ya jugó contra el Cesena, lo que pasó ese día dice
 * más que diez partidos contra equipos "parecidos" al Cesena.
 *
 * Se multiplica en vez de sustituir: con uno o dos enfrentamientos no hay
 * muestra para decidir solo con ellos, pero sí para que pesen bastante más.
 */
const PESO_ENFRENTAMIENTO = 3;

/**
 * Cuota de dos resultados que no pueden darse a la vez.
 *
 * No es una aproximación: con cuotas de 2,00 y 3,00 la probabilidad conjunta es
 * 1/2 + 1/3 = 0,833, y 1 / 0,833 son exactamente los 1,20 que da la fórmula.
 * Hereda el margen de las cuotas de las que sale, así que no inventa valor.
 */
function dobleOportunidad(a: number, b: number): number {
  if (a <= 1 || b <= 1) return 0;
  return Number(((a * b) / (a + b)).toFixed(2));
}

/**
 * Cuánto de la métrica concede el rival, comparado con lo normal.
 *
 * Devuelve un factor: 1 es un rival del montón, 1,3 uno que concede un 30% más
 * que la media —una defensa que se deja rematar— y 0,8 uno que concede un 20%
 * menos.
 *
 * Sin esto solo se mira la mitad del partido. "Remates del Sassuolo" no
 * depende solo del Sassuolo: un rival que se encierra y regala el balón
 * dispara ese número aunque el Sassuolo juegue exactamente igual que siempre.
 *
 * Se mide sobre lo que el rival ha concedido en sus propios partidos, que es
 * un dato suyo y no una suposición a partir de su categoría.
 */
/*
 * El factor no cambia entre las líneas de un mismo mercado.
 *
 * Lo que concede el Cesena en remates es lo mismo para "más de 10.5" que para
 * "menos de 14.5", pero se recalculaba en cada una: seis métricas por cuatro
 * líneas por dos sentidos, cuarenta y ocho veces la misma cuenta sobre veinte
 * partidos, y otras tantas por el otro equipo. Se guarda por rival, métrica y
 * fecha, que es de lo único que depende.
 */
const FACTORES = new Map<string, number>();
cuandoCambienLosDatos(() => FACTORES.clear());

function factorDelRival(
  rival: Equipo,
  met: { clave?: string; valor: (p: Partido, esLocal: boolean) => number },
  mediaCompeticion: number,
  /** Nada posterior a esta fecha: al medir el modelo, el futuro no existe. */
  antesDe: string,
): number {
  if (mediaCompeticion <= 0) return 1;

  const memo = `${rival.id}|${met.clave ?? ''}|${antesDe}`;
  const guardado = FACTORES.get(memo);
  if (guardado !== undefined) return guardado;

  const suyos = partidosDelEquipoEnTodas(rival.nombre, rival.bandera)
    .filter(({ partido }) => partido.estado === 'finalizado' && partido.fecha < antesDe)
    .slice(0, 20);
  if (suyos.length < 5) {
    FACTORES.set(memo, 1);
    return 1;
  }

  // Lo que le hicieron A ÉL: el valor del otro lado del marcador.
  const concedido =
    suyos.reduce((a, { partido, esLocal }) => a + met.valor(partido, !esLocal), 0) / suyos.length;

  /*
   * Se recorta a un ±35%. Un rival recién ascendido con cinco partidos malos
   * daría un factor de 2 y convertiría cualquier línea en un pick seguro, que
   * es exactamente el error que estamos arreglando, solo que del otro lado.
   */
  const factor = Math.min(1.35, Math.max(0.65, concedido / mediaCompeticion));
  FACTORES.set(memo, factor);
  return factor;
}

/**
 * La tasa de acierto contando cada partido por lo que se parece al de hoy.
 *
 * Devuelve `null` cuando no hay muestra suficiente entre los partidos que se
 * parecen: en ese caso no se corrige nada y manda el conteo de siempre. Es
 * preferible quedarse con el dato crudo que fabricar una probabilidad a partir
 * de dos partidos.
 */
function tasaEnContexto(
  valores: number[],
  pesos: number[],
  linea: number,
  sentido: 'mas' | 'menos',
): number | null {
  const acierta = (v: number) => (sentido === 'mas' ? v > linea : v < linea);
  let aciertos = 0;
  let total = 0;
  for (let i = 0; i < Math.min(valores.length, 20); i++) {
    const peso = pesos[i] ?? 1;
    if (acierta(valores[i])) aciertos += peso;
    total += peso;
  }
  // Menos de cuatro partidos equivalentes no es una muestra, es una anécdota.
  return total >= 4 ? aciertos / total : null;
}

/**
 * Junta el histórico crudo con lo que dice el contexto de hoy.
 *
 * Las dos correcciones tiran en la misma dirección pero por caminos distintos:
 * el contexto mira qué hizo ESTE equipo contra rivales así, y el factor mira
 * qué concede ESE rival a cualquiera. Cuando las dos coinciden, la corrección
 * es fuerte; cuando se contradicen, se anulan entre ellas y queda algo parecido
 * al dato crudo, que es lo prudente.
 *
 * La mezcla es al 50% a propósito, no al 100% de la corregida: el conteo de los
 * últimos partidos sigue siendo un dato real y no se tira por la borda porque
 * el rival de hoy sea distinto.
 */
function probabilidadAjustada(
  base: number,
  enContexto: number | null,
  factorRival: number,
  sentido: 'mas' | 'menos',
): number {
  let p = enContexto === null ? base : base * 0.5 + enContexto * 0.5;

  /*
   * Un rival que concede más empuja hacia arriba los "más de" y hunde los
   * "menos de". El desvío se reparte a la mitad porque el factor ya viene de
   * una media de veinte partidos y aplicarlo entero exagera.
   */
  const desvio = (factorRival - 1) * 0.5;
  p += sentido === 'mas' ? desvio * p : -desvio * p;

  return Math.min(0.94, Math.max(0.06, p));
}

/**
 * Lo que el histórico no cuenta, en una frase, para pegar al argumento.
 *
 * Solo habla cuando hay algo que decir: si el rival de hoy se parece a los de
 * siempre y no concede nada raro, devuelve cadena vacía y el argumento queda
 * como estaba. Añadir una coletilla a todos los picks es la mejor forma de que
 * nadie lea ninguna.
 */
function notaDeContexto(
  equipo: Equipo,
  rival: Equipo,
  met: { valor: (p: Partido, esLocal: boolean) => number },
  mediaCompeticion: number,
  fuerzaHoy: number | null,
  antesDe: string,
): string {
  const partes: string[] = [];

  // ¿Es este rival muy distinto de los que viene enfrentando?
  const suyos = partidosDelEquipoEnTodas(equipo.nombre, equipo.bandera)
    .filter(({ partido }) => partido.estado === 'finalizado' && partido.fecha < antesDe)
    .slice(0, 10);
  const fuerzas = suyos
    .map(({ partido, esLocal }) => fuerzaDe(esLocal ? partido.visitanteId : partido.localId))
    .filter((f): f is number => f !== null);

  if (fuerzas.length >= 5 && fuerzaHoy !== null) {
    const media = fuerzas.reduce((a, b) => a + b, 0) / fuerzas.length;
    const dif = fuerzaHoy - media;
    if (dif <= -8)
      partes.push(
        `${rival.nombre} es más flojo que los rivales que viene enfrentando, así que es probable que domine más de lo normal`,
      );
    else if (dif >= 8)
      partes.push(
        `${rival.nombre} es más fuerte que sus rivales recientes, así que le costará más que de costumbre`,
      );
  }

  // ¿Y este rival concede mucho o poco de esta métrica?
  const factor = factorDelRival(rival, met, mediaCompeticion, antesDe);
  if (factor >= 1.15)
    partes.push(`${rival.nombre} concede bastante más de lo normal en este apartado`);
  else if (factor <= 0.85)
    partes.push(`${rival.nombre} concede bastante menos de lo normal en este apartado`);

  return partes.length ? ` ${partes.join('; y ')}.` : '';
}

/** Cuenta cuantas veces la serie supera la linea, del mas reciente al mas viejo. */
function evalua(valores: number[], linea: number, sentido: 'mas' | 'menos') {
  const acierta = (v: number) => (sentido === 'mas' ? v > linea : v < linea);
  const racha = valores.slice(0, 10).map(acierta);
  return {
    racha,
    aciertosL5: valores.slice(0, 5).filter(acierta).length,
    aciertosL10: racha.filter(Boolean).length,
    aciertosL20: valores.slice(0, 20).filter(acierta).length,
    muestraL20: Math.min(20, valores.length),
    // La muestra larga, para el modo de ventana ampliada. No se enseña: solo
    // entra en la probabilidad cuando hay bastantes partidos detrás.
    aciertosL40: valores.slice(0, 40).filter(acierta).length,
    muestraL40: Math.min(40, valores.length),
    media: valores.slice(0, 10).reduce((a, b) => a + b, 0) / Math.max(1, Math.min(10, valores.length)),
  };
}

/**
 * Ventana ampliada, para medirla contra la de siempre.
 *
 * El modelo mira los últimos 10 y 20 partidos. La pregunta es si mirar también
 * los 40 da mejores picks —más muestra, menos ruido— o peores —la forma de hace
 * un año no dice nada—. No se decide opinando: se enciende esto, se corre el
 * backtest y se compara el retorno. `scripts/backtest.ts --modo 1`.
 */
let VENTANA_LARGA = false;
export function usaVentanaLarga(valor: boolean): void {
  VENTANA_LARGA = valor;
  CACHE.clear();
  FACTORES.clear();
}

/**
 * Probabilidad del modelo: mezcla la tasa reciente con la de la muestra larga
 * y la empuja hacia el 50% cuando hay pocos partidos (encogimiento bayesiano).
 */
function probabilidad(
  aciertosL10: number,
  aciertosL20: number,
  muestra: number,
  aciertosL40 = 0,
  muestraL40 = 0,
): number {
  const corto = aciertosL10 / 10;
  const largo = aciertosL20 / Math.max(1, muestra);

  if (VENTANA_LARGA && muestraL40 >= 25) {
    const muyLargo = aciertosL40 / muestraL40;
    const cruda = corto * 0.45 + largo * 0.35 + muyLargo * 0.2;
    const peso = Math.min(1, muestraL40 / 30);
    return Math.min(0.94, Math.max(0.06, 0.5 + (cruda - 0.5) * (0.55 + 0.45 * peso)));
  }

  const cruda = corto * 0.62 + largo * 0.38;
  const peso = Math.min(1, muestra / 16);
  return Math.min(0.94, Math.max(0.06, 0.5 + (cruda - 0.5) * (0.55 + 0.45 * peso)));
}

/**
 * Un pick solo merece salir si el precio es apostable y la ventaja es real.
 * Sin este filtro la lista se llena de "menos de 0.5 tarjetas" a cuota 1.06.
 */
/*
 * ── Estos números salen de medir, no de intuición ───────────────────────────
 *
 * El backtest sobre 29.322 picks de 3.446 partidos jugados dejó esto:
 *
 *   ventaja < 10%    9.473 picks   -7,9% de retorno
 *   ventaja 10-20%  15.316 picks   -4,3%
 *   ventaja 20-35%   3.996 picks  +12,1%
 *   ventaja > 35%      537 picks  +86,3%
 *
 * Por debajo del 20% se pierde dinero de forma sistemática, y ahí estaba el
 * corte: en el 6%. El 85% de lo que se publicaba era ruido que restaba.
 *
 * Publicar menos y mejor no es una opinión de diseño: es lo que dicen tres mil
 * partidos.
 */
const VENTAJA_MINIMA = 20;
/** Al "menos de" se le exige más: es un mercado más aburrido y peor pagado. */
const VENTAJA_MINIMA_MENOS = 25;

/*
 * Las faltas se van.
 *
 *   faltas   11.508 picks   60,0% de acierto   -6,7% de retorno
 *
 * Eran el 39% del catálogo entero y el mercado que más dinero perdía: solas se
 * comían la ganancia de todos los demás. Aciertan un 60%, que suena bien, pero
 * a las cuotas que se pagan un 60% no basta.
 */
const FAMILIAS_APAGADAS = new Set<Familia>(['faltas']);

/**
 * Si el pick existe siquiera.
 *
 * Listón bajo: sirve para que la ficha de un partido tenga algo que enseñar.
 * Quien busca el Necaxa–León quiere ver análisis de ESE partido, y una pantalla
 * vacía no le ayuda a nada.
 */
function admisible(cuota: number, ventaja: number, sentido: 'mas' | 'menos'): boolean {
  if (cuota < 1.18 || cuota > 6) return false;
  return ventaja >= (sentido === 'menos' ? 11 : 6);
}

/**
 * Si el pick se recomienda de verdad.
 *
 * Este es el listón que sale del backtest, y el que separa lo que la app pone
 * en la portada de lo que solo enseña si vas a buscarlo. Los que no lo pasan
 * siguen existiendo en la ficha del partido, marcados como lo que son: una
 * tendencia sin ventaja suficiente sobre el precio.
 *
 * La diferencia importa para poder decir la verdad: el 25,8% de retorno medido
 * es el de los recomendados. Si se mezclaran, ese número dejaría de aplicar a
 * nada concreto.
 */
function recomendable(familia: Familia, aciertosL10: number): boolean {
  if (FAMILIAS_APAGADAS.has(familia)) return false;
  return aciertosL10 >= 8;
}

/**
 * Cuanto tira cada familia de mercado en la portada. Un pick de goles vende
 * mucho mas que uno de pases completados, aunque el numero sea igual de bueno.
 */
const TIRON: Record<Familia, number> = {
  goles: 1, resultado: 0.95, tiros: 0.92, asistencias: 0.85, corners: 0.8,
  tarjetas: 0.72, defensa: 0.66, combinadas: 0.6, faltas: 0.42, pases: 0.45,
};

/**
 * Orden de la portada. Manda la ventaja, pero se pondera por la fiabilidad de
 * la muestra, por el tiron del mercado y por el nombre del sujeto: nadie abre
 * la app para leer sobre el tercer central de un equipo de mitad de tabla.
 */
function valor(
  p: { ventaja: number; probabilidad: number; muestraL20: number; familia: Familia },
  fama: number,
) {
  return (
    p.ventaja *
    p.probabilidad *
    TIRON[p.familia] *
    Math.min(1, p.muestraL20 / 12) *
    Math.pow(1.055, Math.max(0, fama - 72))
  );
}

/**
 * Reparte una lista ya ordenada para que no salgan seguidos picks del mismo
 * mercado ni del mismo equipo.
 *
 * Va exportada porque el orden lo decide cada pantalla —por acierto, por
 * cuota, por lo que sea— y cualquier reordenación deshace el reparto: si esto
 * se aplicara solo al generar, Inicio volvería a juntar los hándicaps al
 * ordenar a su manera. Se aplica al final, sobre lo que se va a enseñar.
 *
 * No descarta nada: lo que no cabe en su sitio baja unos puestos.
 */
export function reparteVariedad(lista: Pick[]): Pick[] {
  /*
   * Se reparte por VENTANA, no por cupo total.
   *
   * El primer intento ponía un tope por mercado sobre el total de la lista, y
   * como ese total es enorme el tope salía en quinientos: no limitaba nada y
   * la portada seguía abriendo con hándicap tras hándicap. Lo que molesta no
   * es cuántos hay en total, es verlos seguidos.
   *
   * Así que se mira solo lo último colocado: como mucho dos del mismo mercado
   * y uno del mismo equipo o jugador en cada seis. El siguiente que no cumpla
   * espera su turno unos puestos, no se descarta —la lista sigue completa—.
   */
  const VENTANA = 6;
  /*
   * Solo se reparte la parte de arriba.
   *
   * La variedad importa en lo que se ve; del pick trescientos en adelante
   * nadie está mirando si dos comparten mercado. Repartir la lista entera
   * —y se recalcula en cada entrega parcial— multiplicaba por cuatro el
   * tiempo de montar la portada.
   */
  const CABEZA = 300;
  const cabeza = lista.slice(0, CABEZA);
  const resto = lista.slice(CABEZA);

  const usado = new Array(cabeza.length).fill(false);
  const salida: Pick[] = [];
  // Cuántos hay del mismo mercado y del mismo sujeto en la ventana. Se
  // llevan al vuelo en vez de recontar la ventana en cada vuelta.
  const porMetrica = new Map<string, number>();
  const porSujeto = new Map<string, number>();
  const suma = (m: Map<string, number>, k: string, n: number) =>
    m.set(k, Math.max(0, (m.get(k) ?? 0) + n));

  let inicio = 0;
  for (let n = 0; n < cabeza.length; n++) {
    while (inicio < cabeza.length && usado[inicio]) inicio++;
    let elegido = -1;
    // Se miran unos pocos candidatos, no la lista entera: la lista ya viene
    // ordenada, así que con cuarenta hay de sobra para encontrar variedad
    // sin enterrar un buen pick.
    for (let i = inicio, mirados = 0; i < cabeza.length && mirados < 40; i++) {
    if (usado[i]) continue;
    mirados++;
    const p = cabeza[i];
    /*
     * Uno por mercado en cada ventana, no dos.
     *
     * Con dos, el handicap seguia copando la parte de arriba: al generarse
     * es solo el 10% de los picks, pero un "+1.5" acierta casi siempre y
     * con el orden por probabilidad se cuela delante de todo. Un pick que
     * gana el 95% de las veces y paga 1,20 no es un hallazgo, es una
     * obviedad; lo que interesa es que quepa de todo.
     */
    if ((porMetrica.get(p.metrica) ?? 0) < 1 && (porSujeto.get(p.sujetoId) ?? 0) < 1) {
      elegido = i;
      break;
    }
    }
    // Si entre esos no hay nada distinto, manda el orden: más vale repetir
    // mercado que enterrar el mejor pick.
    if (elegido === -1) elegido = inicio;

    const p = cabeza[elegido];
    usado[elegido] = true;
    salida.push(p);
    suma(porMetrica, p.metrica, 1);
    suma(porSujeto, p.sujetoId, 1);

    // Lo que sale de la ventana deja de contar.
    const viejo = salida[salida.length - 1 - VENTANA];
    if (viejo) {
    suma(porMetrica, viejo.metrica, -1);
    suma(porSujeto, viejo.sujetoId, -1);
    }
  }
  return [...salida, ...resto];
}

// ------------------------------------------------------------ definicion de metricas

type Extractor = (r: RegistroJugador) => number;

interface MetricaJugador {
  clave: string;
  etiqueta: string;
  /** Como se lee en el mercado: "Más de 0.5 remates a puerta". */
  mercado: string;
  familia: Familia;
  extractor: Extractor;
  /** Lineas que suele ofrecer el mercado para esa metrica. */
  lineas: number[];
  /** Solo se ofrece a jugadores de estas posiciones. */
  posiciones?: string[];
}

/**
 * Solo mercados que las casas ofrecen de verdad, con las lineas que ofrecen.
 *
 * Esto no es un detalle: antes la app sacaba cosas como "mas de 2.5 despejes"
 * o "mas de 74.5 minutos", que no existen en ningun sitio y no se pueden
 * apostar. Los que quedan son los que publican bet365, Betano y compania:
 * tiros, tiros a puerta, goles, asistencias, faltas, entradas, pases, tarjeta
 * y paradas del portero. Fuera despejes, duelos, intercepciones, toques en el
 * area y minutos.
 */
export const METRICAS_JUGADOR: MetricaJugador[] = [
  { clave: 'goles', etiqueta: 'Goles', mercado: 'goles', familia: 'goles', extractor: (r) => r.goles, lineas: [0.5, 1.5], posiciones: ['DEL', 'MED'] },
  { clave: 'remates', etiqueta: 'Remates', mercado: 'remates', familia: 'tiros', extractor: (r) => r.remates, lineas: [0.5, 1.5, 2.5, 3.5, 4.5] },
  { clave: 'rematesPuerta', etiqueta: 'Remates a puerta', mercado: 'remates a puerta', familia: 'tiros', extractor: (r) => r.rematesPuerta, lineas: [0.5, 1.5, 2.5] },
  { clave: 'asistencias', etiqueta: 'Asistencias', mercado: 'asistencias', familia: 'asistencias', extractor: (r) => r.asistencias, lineas: [0.5, 1.5], posiciones: ['DEL', 'MED'] },
  { clave: 'faltasCometidas', etiqueta: 'Faltas cometidas', mercado: 'faltas cometidas', familia: 'faltas', extractor: (r) => r.faltasCometidas, lineas: [0.5, 1.5, 2.5, 3.5] },
  { clave: 'faltasRecibidas', etiqueta: 'Faltas recibidas', mercado: 'faltas recibidas', familia: 'faltas', extractor: (r) => r.faltasRecibidas, lineas: [0.5, 1.5, 2.5] },
  { clave: 'entradas', etiqueta: 'Entradas', mercado: 'entradas', familia: 'defensa', extractor: (r) => r.entradas, lineas: [0.5, 1.5, 2.5, 3.5], posiciones: ['DEF', 'MED'] },
  // Las casas ponen la linea de pases en decenas, no de diez en diez.
  { clave: 'pases', etiqueta: 'Pases completados', mercado: 'pases completados', familia: 'pases', extractor: (r) => r.pasesCompletados, lineas: [14.5, 24.5, 34.5, 44.5, 54.5] },
  { clave: 'amarillas', etiqueta: 'Tarjeta amarilla', mercado: 'tarjeta amarilla', familia: 'tarjetas', extractor: (r) => r.amarillas, lineas: [0.5] },
  { clave: 'paradas', etiqueta: 'Paradas', mercado: 'paradas', familia: 'defensa', extractor: (r) => r.paradas, lineas: [1.5, 2.5, 3.5, 4.5, 5.5], posiciones: ['POR'] },
];

interface MetricaEquipo {
  clave: string;
  etiqueta: string;
  mercado: string;
  familia: Familia;
  /** Valor del equipo en un partido suyo. */
  valor: (p: Partido, esLocal: boolean) => number;
  lineas: number[];
}

/** Mercados de equipo, tambien con las lineas que publican las casas. */
export const METRICAS_EQUIPO: MetricaEquipo[] = [
  { clave: 'goles', etiqueta: 'Goles del equipo', mercado: 'goles del equipo', familia: 'goles', valor: (p, l) => (l ? p.golesLocal : p.golesVisitante), lineas: [0.5, 1.5, 2.5, 3.5] },
  { clave: 'remates', etiqueta: 'Remates del equipo', mercado: 'remates del equipo', familia: 'tiros', valor: (p, l) => (l ? p.estadisticas.local : p.estadisticas.visitante).remates, lineas: [8.5, 10.5, 12.5, 14.5] },
  { clave: 'rematesPuerta', etiqueta: 'Remates a puerta', mercado: 'remates a puerta del equipo', familia: 'tiros', valor: (p, l) => (l ? p.estadisticas.local : p.estadisticas.visitante).rematesPuerta, lineas: [2.5, 3.5, 4.5, 5.5] },
  { clave: 'corners', etiqueta: 'Córners', mercado: 'córners del equipo', familia: 'corners', valor: (p, l) => (l ? p.estadisticas.local : p.estadisticas.visitante).corners, lineas: [3.5, 4.5, 5.5, 6.5] },
  { clave: 'tarjetas', etiqueta: 'Tarjetas', mercado: 'tarjetas del equipo', familia: 'tarjetas', valor: (p, l) => (l ? p.estadisticas.local : p.estadisticas.visitante).amarillas, lineas: [1.5, 2.5, 3.5] },
];

export const METRICAS_PARTIDO = [
  { clave: 'golesTotales', mercado: 'goles', familia: 'goles' as Familia, valor: (p: Partido) => p.golesLocal + p.golesVisitante, lineas: [1.5, 2.5, 3.5] },
  /*
   * Ambos marcan: 1 si marcaron los dos, 0 si no. Con la línea en 0.5, "más"
   * es el Sí y "menos" es el No.
   */
  { clave: 'ambosMarcan', mercado: 'ambos marcan', familia: 'goles' as Familia, valor: (p: Partido) => (p.golesLocal > 0 && p.golesVisitante > 0 ? 1 : 0), lineas: [0.5] },
  /*
   * Goles en el primer tiempo. Sin marcador al descanso el valor es NaN y el
   * partido se queda fuera de la muestra: no se cuenta como un 0-0.
   */
  { clave: 'golesPrimeraParte', mercado: 'goles en el primer tiempo', familia: 'goles' as Familia, valor: (p: Partido) => golesAlDescanso(p), lineas: [0.5, 1.5] },
  { clave: 'cornersTotales', mercado: 'córners', familia: 'corners' as Familia, valor: (p: Partido) => p.estadisticas.local.corners + p.estadisticas.visitante.corners, lineas: [8.5, 9.5, 10.5, 11.5] },
  { clave: 'tarjetasTotales', mercado: 'tarjetas', familia: 'tarjetas' as Familia, valor: (p: Partido) => p.estadisticas.local.amarillas + p.estadisticas.visitante.amarillas, lineas: [3.5, 4.5, 5.5] },
  { clave: 'rematesTotales', mercado: 'remates', familia: 'tiros' as Familia, valor: (p: Partido) => p.estadisticas.local.remates + p.estadisticas.visitante.remates, lineas: [21.5, 24.5, 26.5] },
];

/** Goles de la primera parte, o NaN si el partido no trae el marcador al descanso. */
function golesAlDescanso(p: Partido): number {
  const l = p.golesLocalDescanso;
  const v = p.golesVisitanteDescanso;
  return typeof l === 'number' && typeof v === 'number' ? l + v : NaN;
}

/** Los mercados de partido que no necesitan el acta con las estadísticas. */
const SOLO_MARCADOR = new Set(['golesTotales', 'ambosMarcan', 'golesPrimeraParte']);

/**
 * Las líneas de hándicap que se ofrecen.
 *
 * Solo de media línea: con línea entera (+1, -2) el empate a hándicap devuelve
 * la apuesta, y eso no se puede contar como acierto ni como fallo sin mentir en
 * la racha. Con la media no hay empate posible: o se cubre o no.
 */
const HANDICAPS = [-1.5, -0.5, 0.5, 1.5];

// ------------------------------------------------------------------- fabrica

/** Todas las familias, en el orden en el que salen los chips. */
export const FAMILIAS: { id: Familia; nombre: string }[] = [
  { id: 'goles', nombre: 'Goles' },
  { id: 'tiros', nombre: 'Tiros' },
  { id: 'corners', nombre: 'Córners' },
  { id: 'tarjetas', nombre: 'Tarjetas' },
  { id: 'resultado', nombre: 'Resultado' },
  { id: 'asistencias', nombre: 'Asistencias' },
  { id: 'pases', nombre: 'Pases' },
  { id: 'faltas', nombre: 'Faltas' },
  { id: 'defensa', nombre: 'Defensa' },
  { id: 'combinadas', nombre: 'Otros' },
];

const CACHE = new Map<string, Pick[]>();

/*
 * Se vacía cuando llegan datos nuevos, como las demás.
 *
 * Estos picks se calculan a partir de la temporada, que sale del archivo
 * descargado. El motor tiraba su caché de temporadas y el índice de escudos
 * tiraba la suya, pero esta se quedaba: después de refrescar los datos, un
 * partido ya visitado seguía enseñando los picks calculados con los resultados
 * de antes —líneas viejas, rachas viejas— y no había forma de que se
 * actualizaran sin recargar la app entera.
 *
 * Se nota poco al abrir, porque ahora los datos llegan antes de pintar nada.
 * Se nota cada seis horas, que es cuando la app vuelve a preguntar al servidor
 * con la app abierta.
 */
cuandoCambienLosDatos(() => CACHE.clear());

/*
 * Si un partido trae el detalle —remates, córners, tarjetas— o vino sin él.
 *
 * Cuando el importador no puede bajar las estadísticas de un partido, las deja
 * a cero: así se rellena una estadística ausente, y un cero de ese origen es
 * indistinguible de un cero de verdad. El único contador que nunca es cero en
 * un partido jugado es el de remates —nadie termina noventa minutos sin tirar
 * ni una vez—, así que remates a cero significa "no hubo dato", no "no remató".
 *
 * Se usa para no meter esos partidos en la muestra de tiros, córners y
 * tarjetas: contarlos como cero fabrica una racha de "menos de" que no ocurrió,
 * y esta app no inventa picks. Los goles no lo necesitan: están siempre.
 */
export function tieneDetalle(p: Partido, esLocal: boolean): boolean {
  return (esLocal ? p.estadisticas.local : p.estadisticas.visitante).remates > 0;
}

/*
 * ---------------------------------------------------------------------------
 * La media de la competición, sin recorrerla entera cada vez.
 *
 * Para poner precio a una línea hace falta la media de la competición hasta la
 * fecha del partido —cuántos córners se pitan por partido, cuántos remates—, y
 * eso se calculaba filtrando TODOS los partidos de la temporada y sumando, una
 * vez por cada métrica y por cada partido analizado. Con "Todas" la temporada
 * son casi 18.000 partidos y la portada analiza unos ochenta: unos once
 * millones de sumas para pintar una pantalla. Medido: 205 ms por partido, siete
 * segundos largos de reloj parado al abrir.
 *
 * Aquí se hace una sola pasada por métrica y se guardan las sumas acumuladas.
 * Como los partidos van ordenados por fecha, la media hasta un día cualquiera
 * es una búsqueda binaria y una división. La cuenta que sale es exactamente la
 * misma; lo que cambia es que se calcula una vez en vez de ochenta.
 * ---------------------------------------------------------------------------
 */
interface Acumulado {
  fechas: string[];
  /** Suma de la métrica en los `i` primeros partidos. */
  suma: Float64Array;
  /** Cuántos valores entraron en esos `i` primeros (dos por partido, o uno). */
  cuenta: Int32Array;
}

const FINALIZADOS = new Map<string, Partido[]>();
const ACUMULADOS = new Map<string, Acumulado>();
cuandoCambienLosDatos(() => {
  FINALIZADOS.clear();
  ACUMULADOS.clear();
});

/** Los partidos ya jugados de una temporada, por fecha. Una vez por temporada. */
function finalizadosDe(competicionId: string, partidos: Partido[]): Partido[] {
  const guardado = FINALIZADOS.get(competicionId);
  if (guardado) return guardado;
  const lista = partidos
    .filter((p) => p.estado === 'finalizado')
    .sort((a, b) => a.fecha.localeCompare(b.fecha));
  FINALIZADOS.set(competicionId, lista);
  return lista;
}

/**
 * Media de la métrica en la competición contando solo lo jugado antes de
 * `antesDe`. El recorte en el tiempo importa: al medir el modelo contra el
 * pasado, la media de hoy no se conocía aquel día.
 */
function mediaDeLaCompeticion(
  competicionId: string,
  partidos: Partido[],
  /** Identifica el acumulado: métrica + si excluye los partidos sin detalle. */
  clave: string,
  /** Lo que aporta un partido: la suma y cuántos valores son. */
  aporta: (p: Partido) => { suma: number; cuenta: number },
  antesDe: string,
  minimo = 1,
): number {
  const memo = `${competicionId}|${clave}`;
  let acc = ACUMULADOS.get(memo);
  if (!acc) {
    const jugados = finalizadosDe(competicionId, partidos);
    const fechas = new Array<string>(jugados.length);
    const suma = new Float64Array(jugados.length + 1);
    const cuenta = new Int32Array(jugados.length + 1);
    for (let i = 0; i < jugados.length; i++) {
      const p = jugados[i];
      fechas[i] = p.fecha;
      const { suma: s, cuenta: c } = aporta(p);
      suma[i + 1] = suma[i] + s;
      cuenta[i + 1] = cuenta[i] + c;
    }
    acc = { fechas, suma, cuenta };
    ACUMULADOS.set(memo, acc);
  }

  // Cuántos partidos hay antes de esa fecha (búsqueda binaria: van ordenados).
  let bajo = 0;
  let alto = acc.fechas.length;
  while (bajo < alto) {
    const medio = (bajo + alto) >> 1;
    if (acc.fechas[medio] < antesDe) bajo = medio + 1;
    else alto = medio;
  }

  return acc.suma[bajo] / Math.max(minimo, acc.cuenta[bajo]);
}

/** Picks de un partido concreto. */
export function picksDePartido(
  competicionId: string,
  partidoId: string,
  casaId: string,
  /** Competiciones compradas por el usuario; '*' son todas. */
  libres?: Set<string>,
): Pick[] {
  /*
   * La clave del cache incluye si hay compra: si no, el primer cálculo (sin
   * derechos cargados todavía) dejaría los candados puestos para siempre,
   * incluso después de pagar.
   */
  const conAcceso = !!libres && libres.size > 0;
  const clave = `${partidoId}-${casaId}-${conAcceso ? [...libres].sort().join(",") : "libre0"}`;
  const guardado = CACHE.get(clave);
  if (guardado) return guardado;

  const t = temporada(competicionId);
  const partido = t.porPartido.get(partidoId);
  if (!partido) return [];

  const local = t.porEquipo.get(partido.localId)!;
  const visitante = t.porEquipo.get(partido.visitanteId)!;

  /*
   * La competición que lleva el pick es la del partido, no la que se estaba
   * mirando. Con "Todas" activa la temporada junta a todo el mundo, y un pick
   * de un Alavés–Getafe tiene que decir "LaLiga", no "Todas".
   */
  const compReal = partido.competicionId || competicionId;
  /*
   * Siempre la hora del partido, nunca "En curso". Que se esté jugando lo dice
   * la franja roja de la tarjeta, con el minuto y el marcador de verdad; aquí
   * repetirlo solo quita sitio al club y al rival, que es lo que esta línea
   * tiene que contar.
   */
  const contexto = `${local.nombre} vs ${visitante.nombre} • ${fechaCorta(partido.fecha)}`;
  const picks: Pick[] = [];

  // ------------------------------------------------------- picks de jugador
  const plantel = t.jugadores.filter(
    (x) => x.equipoId === local.id || x.equipoId === visitante.id,
  );

  for (const jug of plantel) {
    // Nada posterior a este partido: medir el modelo contra el pasado no puede
    // usar partidos que en ese momento no se habían jugado.
    const registros = (t.registrosPorJugador.get(jug.id) ?? []).filter(
      (r) => r.partidoId !== partidoId && r.fecha < partido.fecha,
    );
    /*
     * La línea se mide SOLO con los partidos que jugó de titular. "25 minutos
     * los juega cualquiera": una media de remates sacada de cameos de suplente
     * no dice nada de lo que hará arrancando. Y pedir 6 titularidades deja
     * fuera, de paso, al que casi nunca sale de inicio.
     */
    const historial = registros.filter((r) => r.titular === true);
    // Con menos de 6 titularidades no hay muestra suficiente —ni es un titular.
    if (historial.length < 6) continue;
    /*
     * Y tiene que ser titular casi siempre. De sus últimas apariciones, la
     * mayoría de inicio: así el pick no cae en un jugador de rotación que suele
     * entrar del banco y acaba anulado por no llegar a jugar de titular. Sobre
     * los partidos que jugó, no sobre el calendario —a quien no se convoca ni
     * le sale registro—, pero basta para separar al fijo del rotación.
     */
    const recientes = [...registros].sort((a, b) => (a.fecha < b.fecha ? 1 : -1)).slice(0, 10);
    const tasaTitular = recientes.length
      ? recientes.filter((r) => r.titular).length / recientes.length
      : 0;
    if (tasaTitular < 0.6) continue;
    if (jug.rol === 'suplente') continue;

    for (const met of METRICAS_JUGADOR) {
      if (met.posiciones && !met.posiciones.includes(jug.posicion)) continue;
      const valores = historial.map(met.extractor);

      /*
       * Un historial entero a cero no es un dato: es un dato que falta.
       *
       * Hay métricas que solo trae SofaScore —pases completados y entradas—, y
       * cuando esa fuente no contesta, el importador las deja a cero en cada
       * partido. El motor no distinguía: diez ceros son "acierta 10 de 10" para
       * un "menos de 14.5 pases", así que saldría publicado como un pick
       * segurísimo de un jugador del que no sabemos absolutamente nada.
       *
       * Hoy no hay ninguno así —comprobado sobre los 1.732 publicados—, pero es
       * cuestión de que la fuente falle un día entero, que ya pasó el 24 de
       * septiembre. Un cero de verdad existe (un central que no da una entrada),
       * pero DIEZ ceros seguidos en una métrica que se mide en decenas es la
       * firma de la fuente caída, no del jugador.
       */
      if (!valores.some((v) => v > 0)) continue;

      // Media de toda la temporada: es lo que ve la casa al poner el precio.
      const mediaLarga = valores.reduce((a, b) => a + b, 0) / Math.max(1, valores.length);

      /*
       * En props de jugador las casas publican "mas de", no "menos de".
       * Nadie ofrece "menos de 1.5 remates de tal jugador": el mercado que
       * existe es el contrario. Ofrecerlo era inventarse una apuesta que el
       * usuario no puede colocar en ningun sitio.
       */
      for (const l of met.lineas) {
        for (const sentido of ['mas'] as const) {
          const ev = evalua(valores, l, sentido);
          // Solo interesa lo que se repite: 7 de 10 o mejor.
          if (ev.aciertosL10 < 7) continue;
          const prob = probabilidad(ev.aciertosL10, ev.aciertosL20, ev.muestraL20, ev.aciertosL40, ev.muestraL40);
          const id = `${partidoId}-${jug.id}-${met.clave}-${l}-${sentido}`;
          // El precio lo pone el mercado mirando al puesto, no a este jugador.
          const pMercado = probMercadoJugador(met.clave, l, jug.posicion, jug.nivel, mediaLarga);
          const cuota = precioDe(sentido === 'mas' ? pMercado : 1 - pMercado, casaId, id);
          const ventaja = Number(((prob - 1 / cuota) * 100).toFixed(1));
          if (!admisible(cuota, ventaja, sentido)) continue;

          const casa = casaId;
          const nombreMercado = `${sentido === 'mas' ? 'Más' : 'Menos'} de ${linea(l)} ${met.mercado}`;
          picks.push({
            id,
            partidoId,
            competicionId: compReal,
            sujeto: 'jugador',
            sujetoId: jug.id,
            titulo: jug.nombre,
            /*
             * En un pick de jugador lo primero que hay que saber es de qué
             * club es. Las siglas del enfrentamiento ("UTR vs AZA") no lo
             * dicen: ni identifican al equipo del jugador ni se entienden a
             * simple vista. Va el nombre completo del club y, detrás, contra
             * quién y cuándo.
             */
            // El club va junto al nombre, en el título; aquí queda el rival.
            equipo: (jug.equipoId === local.id ? local : visitante).nombre,
            contexto: `vs ${(jug.equipoId === local.id ? visitante : local).nombre} • ${fechaCorta(partido.fecha)}`,
            argumento:
              sentido === 'mas'
                ? `${jug.nombre} superó los ${coma(l)} ${met.mercado} en ${ev.aciertosL10} de sus últimos 10 partidos (${coma(ev.media)} por partido).`
                : `${jug.nombre} se quedó por debajo de ${coma(l)} ${met.mercado} en ${ev.aciertosL10} de sus últimos 10 partidos (${coma(ev.media)} por partido).`,
            familia: met.familia,
            mercado: nombreMercado,
            metrica: met.clave,
            linea: l,
            sentido,
            cuota,
            casa,
            precioReal: false,
            recomendado: recomendable(met.familia, ev.aciertosL10),
            racha: ev.racha,
            aciertosL5: ev.aciertosL5,
            aciertosL10: ev.aciertosL10,
            aciertosL20: ev.aciertosL20,
            muestraL20: ev.muestraL20,
            media: ev.media,
            probabilidad: prob,
            ventaja,
            imagen: jug.bandera,
            esBandera: true,
            nombres: [jug.nombre],
          });
        }
      }
    }
  }

  /*
   * Historial del equipo para tarificar. En una copa o en una continental un
   * equipo apenas ha jugado tres partidos, y con eso no se puede afirmar nada:
   * en ese caso se tira de todo lo suyo en las demás competiciones importadas,
   * que es donde está su liga. Sin esto, un Catanzaro–Sudtirol de Coppa se
   * queda sin un solo pick pese a que los dos equipos tienen media temporada
   * de Serie B a sus espaldas.
   */
  /*
   * Solo cuenta lo que pasó ANTES de este partido.
   *
   * Para un partido que aún no se ha jugado da igual: todo lo terminado es
   * anterior por definición. Importa al medir el modelo contra la temporada
   * pasada, que es la única forma de saber si acierta: sin este filtro, el pick
   * de un partido de octubre se calcularía con los resultados de noviembre y
   * saldría un porcentaje de aciertos que no significa nada. Se llama mirar el
   * futuro, y es la forma más fácil de construir un modelo que parece
   * infalible en las pruebas y falla en cuanto se usa de verdad.
   */
  const antesDeEste = (p: Partido) =>
    p.id !== partidoId && p.estado === 'finalizado' && p.fecha < partido.fecha;

  const historialDe = (equipo: Equipo): { p: Partido; esLocal: boolean }[] => {
    const propios = (t.partidosPorEquipo.get(equipo.id) ?? [])
      .filter(antesDeEste)
      .map((p) => ({ p, esLocal: p.localId === equipo.id }));

    /*
     * Siempre todas las competiciones, aunque en esta ya haya seis partidos.
     *
     * Aqui habia un atajo —si `propios` llegaba a seis se devolvia tal cual y
     * no se miraba nada mas— que en una copa daba picks sencillamente falsos:
     * el "Fulham marca" de la Carabao anunciaba "10 de sus ultimos 10" con
     * media 1,40 cuando el Fulham venia de marcar en 5 de sus ultimos 10 y
     * promediaba 0,90. Los diez de la copa eran los unicos que se miraban, y
     * en una copa se juega contra rivales de otra categoria.
     *
     * El coste es recorrer el archivo entero por equipo, pero
     * `partidosDelEquipoEnTodas` ya lo memoriza.
     */
    // El lado viene dado: fuera de esta competición el equipo tiene otro id,
    // así que compararlo con `localId` daría "visitante" siempre.
    // Con la bandera: sin ella se mezclaban los clubes homónimos de países
    // distintos y el historial salía contaminado con partidos de otro equipo.
    const fuera = partidosDelEquipoEnTodas(equipo.nombre, equipo.bandera)
      .filter(({ partido: otro }) => antesDeEste(otro))
      .map(({ partido: otro, esLocal }) => ({ p: otro, esLocal }));

    const vistos = new Set<string>();
    return [...propios, ...fuera]
      .filter(({ p }) => (vistos.has(p.id) ? false : (vistos.add(p.id), true)))
      .sort((a, b) => b.p.fecha.localeCompare(a.p.fecha));
  };

  // --------------------------------------------------------- picks de equipo
  for (const equipo of [local, visitante]) {
    const suyos = historialDe(equipo);
    if (suyos.length < 6) continue;

    /*
     * Contra quién juega hoy, y cuánto se le parece cada rival del historial.
     *
     * Esto es lo que evita el error del Sassuolo: sus últimos diez partidos
     * fueron contra rivales de Serie A y hoy juega contra uno de Serie B. Los
     * partidos contra equipos parecidos al de hoy pesan más, y los
     * enfrentamientos directos con ese mismo rival pesan el triple.
     */
    const rival = equipo.id === local.id ? visitante : local;
    const fuerzaHoy = fuerzaDe(rival.id) ?? rival.fuerza ?? null;
    const pesosDe = (lista: { p: Partido; esLocal: boolean }[]) =>
      lista.map(({ p, esLocal }) => {
        const rivalId = esLocal ? p.visitanteId : p.localId;
        const peso = pesoPorRival(fuerzaDe(rivalId), fuerzaHoy);
        return rivalId === rival.id ? peso * PESO_ENFRENTAMIENTO : peso;
      });

    for (const met of METRICAS_EQUIPO) {
      /*
       * Los goles están siempre en el acta; tiros, córners y tarjetas solo
       * cuando el importador pudo bajar el detalle. Un partido sin ese dato se
       * guardó con ceros, así que se saca de la muestra: contarlo como cero
       * inventaría una racha de "menos de" que nunca ocurrió.
       */
      const soloConDetalle = met.clave !== 'goles';
      const muestra = soloConDetalle
        ? suyos.filter(({ p, esLocal }) => tieneDetalle(p, esLocal))
        : suyos;
      // Sin al menos seis partidos con ese dato no hay muestra suficiente.
      if (muestra.length < 6) continue;

      const valores = muestra.map(({ p, esLocal }) => met.valor(p, esLocal));
      const pesos = pesosDe(muestra);

      // La media de la competición, con el mismo criterio: los partidos sin
      // detalle no rebajan la media a base de ceros falsos. Recortada en el
      // tiempo, porque la media de hoy no se conocía el día que se está midiendo.
      const mediaCompeticion = mediaDeLaCompeticion(
        competicionId,
        t.partidos,
        `eq-${met.clave}-${soloConDetalle ? 'det' : 'todo'}`,
        (p) => {
          let suma = 0;
          let cuenta = 0;
          for (const esLocal of [true, false]) {
            if (soloConDetalle && !tieneDetalle(p, esLocal)) continue;
            suma += met.valor(p, esLocal);
            cuenta++;
          }
          return { suma, cuenta };
        },
        partido.fecha,
        2,
      );

      for (const l of met.lineas) {
        for (const sentido of ['mas', 'menos'] as const) {
          const ev = evalua(valores, l, sentido);
          if (ev.aciertosL10 < 7) continue;
          /*
           * El conteo crudo —8 de 10— sigue siendo el que se enseña: es un
           * hecho y no se toca. Lo que se corrige es la probabilidad, que
           * siempre fue una estimación, y con ella la ventaja, que decide si
           * el pick llega a publicarse.
           */
          const prob = probabilidadAjustada(
            probabilidad(ev.aciertosL10, ev.aciertosL20, ev.muestraL20, ev.aciertosL40, ev.muestraL40),
            tasaEnContexto(valores, pesos, l, sentido),
            factorDelRival(rival, met, mediaCompeticion, partido.fecha),
            sentido,
          );
          const id = `${partidoId}-${equipo.id}-${met.clave}-${l}-${sentido}`;
          const mediaPropia = valores.reduce((a, b) => a + b, 0) / Math.max(1, valores.length);
          const pMercado = probMercadoEquipo(met.clave, l, mediaCompeticion, mediaPropia);
          const cuota = precioDe(sentido === 'mas' ? pMercado : 1 - pMercado, casaId, id);
          const ventaja = Number(((prob - 1 / cuota) * 100).toFixed(1));
          const casa = casaId;
          if (!admisible(cuota, ventaja, sentido)) continue;

          picks.push({
            id,
            partidoId,
            competicionId: compReal,
            sujeto: 'equipo',
            sujetoId: equipo.id,
            titulo: equipo.nombre,
            contexto,
            argumento:
              `${equipo.nombre} ${sentido === 'mas' ? 'superó' : 'no llegó a'} ${coma(l)} ${met.mercado} en ${ev.aciertosL10} de sus últimos 10 partidos (${coma(ev.media)} de media).` +
              // Y si el rival de hoy cambia el cuadro, se dice. Un ajuste que
              // mueve la probabilidad sin explicarse es una caja negra, y por
              // una caja negra no se paga.
              notaDeContexto(equipo, rival, met, mediaCompeticion, fuerzaHoy, partido.fecha),
            familia: met.familia,
            mercado: `${sentido === 'mas' ? 'Más' : 'Menos'} de ${linea(l)} ${met.mercado}`,
            metrica: met.clave,
            linea: l,
            sentido,
            cuota,
            casa,
            precioReal: false,
            recomendado: recomendable(met.familia, ev.aciertosL10),
            racha: ev.racha,
            aciertosL5: ev.aciertosL5,
            aciertosL10: ev.aciertosL10,
            aciertosL20: ev.aciertosL20,
            muestraL20: ev.muestraL20,
            media: ev.media,
            probabilidad: prob,
            ventaja,
            imagen: equipo.bandera,
            esBandera: true,
            nombres: [equipo.nombre],
          });
        }
      }
    }
  }

  // ------------------------------------------------------ picks de hándicap
  /*
   * Hándicap asiático de línea entera y media (+1.5, +0.5, -0.5, -1.5).
   *
   * Un hándicap suma goles al marcador del equipo antes de mirar quién gana:
   * con +0.5 le vale ganar o empatar; con -1.5 tiene que ganar por dos. Es el
   * mercado natural cuando el 1X2 paga poco por el favorito y demasiado poco
   * por el débil, y no hacía falta ningún dato nuevo: sale de la diferencia de
   * goles de los partidos que el equipo ya lleva jugados.
   *
   * Se evalúa como cualquier otra línea: el hándicap `h` se cubre cuando la
   * diferencia de goles es mayor que `-h`, así que se reutiliza el mismo
   * `evalua` con la línea cambiada de signo.
   */
  /*
   * "Gana" y "Gana o empata": el hándicap -0.5 y el +0.5, con su nombre.
   *
   * Son exactamente esos dos mercados —con +0.5 vale ganar o empatar; con
   * -0.5 hay que ganar— pero salían como "Hándicap +0.5", que no lo entiende
   * nadie. Y salían con el listón general, así que podían aparecer en casi
   * cualquier partido. Ahora tienen uno propio, más alto (ver más abajo), y
   * de cada partido sale como mucho uno: el mejor de los dos equipos.
   */
  let mejorResultado: Pick | null = null;

  for (const equipo of [local, visitante]) {
    const suyos = historialDe(equipo);
    if (suyos.length < 6) continue;

    const rival = equipo.id === local.id ? visitante : local;
    const enCasa = equipo.id === local.id;
    // Diferencia de goles de cada partido, desde el punto de vista del equipo.
    const margenes = suyos.map(({ p, esLocal }) =>
      esLocal ? p.golesLocal - p.golesVisitante : p.golesVisitante - p.golesLocal,
    );

    /*
     * Cuanto se parece cada rival del historial al de hoy, igual que en los
     * picks de equipo de mas arriba.
     *
     * Sin esto el handicap comparaba dos cosas que no hablaban del mismo
     * partido: la cuota SI miraba la diferencia de fuerza (`margenEsperado`,
     * unas lineas mas abajo), pero la probabilidad salia del "10 de 10" crudo,
     * como si el rival de hoy fuera uno mas de los de siempre. En un Gornik
     * Zabrze —que cubre el +1.5 contra media liga polaca— contra el Monaco,
     * eso daba una "ventaja" del 24% que era casi toda de mentira: el mercado
     * ya habia descontado la diferencia de nivel y el modelo no.
     */
    const fuerzaHoyH = fuerzaDe(rival.id) ?? rival.fuerza ?? null;
    const pesosH = suyos.map(({ p, esLocal }) => {
      const rivalId = esLocal ? p.visitanteId : p.localId;
      const peso = pesoPorRival(fuerzaDe(rivalId), fuerzaHoyH);
      return rivalId === rival.id ? peso * PESO_ENFRENTAMIENTO : peso;
    });

    /*
     * Lo que el mercado espera que gane o pierda hoy: la diferencia de fuerza
     * entre los dos, más la ventaja de jugar en casa. Es lo que tarifica el
     * hándicap; la ventaja sale de comparar eso con lo que dice el historial.
     */
    const fuerzaPropia = fuerzaDe(equipo.id) ?? equipo.fuerza ?? 70;
    const fuerzaRival = fuerzaDe(rival.id) ?? rival.fuerza ?? 70;
    const margenEsperado = (fuerzaPropia - fuerzaRival) / 11 + (enCasa ? 0.32 : -0.32);

    for (const h of HANDICAPS) {
      const ev = evalua(margenes, -h, 'mas');
      const deResultado = Math.abs(h) === 0.5;
      // "Gana o empata" pide no haber perdido en 8 de 10; "Gana", 7 victorias.
      if (ev.aciertosL10 < (h === 0.5 ? 8 : 7)) continue;
      // Los de resultado, además, en racha ahora: 4 de los últimos 5.
      if (deResultado && ev.aciertosL5 < 4) continue;

      /*
       * El identificador sigue el formato de todos los demás
       * —partido-sujeto-metrica-linea-sentido—, que es de donde el resolutor
       * saca con qué comparar. La línea es la que se cubre: la diferencia de
       * goles tiene que ser mayor que `-h`.
       *
       * El signo menos va como "m" a propósito: el resolutor parte el
       * identificador por guiones, y un "-1.5" ahí dentro lo partiría en dos y
       * dejaría el pick sin poder liquidarse nunca.
       */
      const lineaCubrir = -h;
      const id = `${partidoId}-${equipo.id}-handicap-${lineaCubrir < 0 ? `m${Math.abs(lineaCubrir)}` : lineaCubrir}-mas`;
      /*
       * La misma mezcla que en los picks de equipo: la mitad del conteo crudo
       * y la mitad de la tasa pesada por el parecido del rival. Aqui no hay
       * `factorDelRival` —no existe un "margen concedido" comparable a una
       * media de competicion, porque el margen ya es la diferencia entre los
       * dos— asi que va en 1 y el ajuste lo hace entero el contexto.
       */
      const base = probabilidad(ev.aciertosL10, ev.aciertosL20, ev.muestraL20, ev.aciertosL40, ev.muestraL40);
      const enContexto = tasaEnContexto(margenes, pesosH, -h, 'mas');
      /*
       * Cuanto manda el contexto sobre el conteo crudo.
       *
       * `probabilidadAjustada` los mezcla siempre a medias, y para un handicap
       * eso se queda corto justo donde mas falta hace. Cuando el rival de hoy
       * no se parece a NINGUNO de los que el equipo lleva enfrentados —Gornik
       * Zabrze cubriendo el +1.5 contra media liga polaca y hoy recibiendo al
       * Monaco— el "10 de 10" no describe el partido de hoy en absoluto, y
       * dejarle la mitad del voto es dejarle demasiado.
       *
       * `pesosH` ya dice exactamente eso: es el parecido de cada rival del
       * historial con el de hoy. Si su media es alta el equipo juega contra
       * gente como la de hoy y el conteo vale; si es baja, casi todo lo que
       * sabemos viene de partidos que no se parecen, y entonces pesa mas lo
       * poco que si se parece.
       */
      const parecidoMedio = pesosH.length
        ? pesosH.reduce((a, b) => a + Math.min(b, 1), 0) / pesosH.length
        : 1;
      // De 0.5 (rivales parecidos, como antes) a 0.85 (rival de otro mundo).
      const pesoContexto = 0.5 + (1 - Math.min(1, parecidoMedio)) * 0.35;
      let prob =
        enContexto === null ? base : base * (1 - pesoContexto) + enContexto * pesoContexto;
      prob = Math.min(0.94, Math.max(0.06, prob));
      /*
       * Probabilidad de cubrirlo según el mercado: la diferencia de goles se
       * reparte como una normal alrededor de lo esperado. `normalSobre` da la
       * probabilidad de quedar POR ENCIMA de la línea, que es justo cubrir el
       * hándicap.
       */
      const pMercado = normalSobre(margenEsperado, 1.6, -h);
      const cuota = precioDe(pMercado, casaId, id);
      const ventaja = Number(((prob - 1 / cuota) * 100).toFixed(1));
      if (!admisible(cuota, ventaja, 'mas')) continue;

      /*
       * El listón de "Gana" y "Gana o empata": solo el equipo que llega como
       * favorito o al menos igualado, y con mucha probabilidad. Un "gana" del
       * que el partido ve por debajo es una corazonada, no un pick.
       */
      if (deResultado) {
        const gana = h < 0;
        if (margenEsperado < (gana ? 0.3 : 0)) continue;
        if (prob < (gana ? 0.66 : 0.8)) continue;
      }

      const signo = h > 0 ? `+${linea(h)}` : linea(h);
      const explica =
        h > 0
          ? `le valen ${h === 0.5 ? 'la victoria y el empate' : `la victoria, el empate y perder por ${Math.floor(h)}`}`
          : `tiene que ganar por ${Math.ceil(-h)} o más`;
      const mercadoH =
        h === 0.5 ? 'Gana o empata' : h === -0.5 ? 'Gana el partido' : `Hándicap ${signo}`;
      const argumentoH =
        h === 0.5
          ? `${equipo.nombre} no perdió en ${ev.aciertosL10} de sus últimos 10 partidos ` +
            `y en ${ev.aciertosL5} de los últimos 5${enCasa ? ', y hoy juega en casa' : ''}.`
          : h === -0.5
            ? `${equipo.nombre} ganó ${ev.aciertosL10} de sus últimos 10 partidos ` +
              `(diferencia media de ${coma(ev.media)} goles)${enCasa ? ' y hoy juega en casa' : ''}.`
            : `Con hándicap ${signo} a ${equipo.nombre} ${explica}. ` +
              `Lo habría cubierto en ${ev.aciertosL10} de sus últimos 10 partidos ` +
              `(diferencia media de ${coma(ev.media)} goles).`;

      const pick: Pick = {
        id,
        partidoId,
        competicionId: compReal,
        sujeto: 'equipo',
        sujetoId: equipo.id,
        titulo: equipo.nombre,
        contexto,
        argumento: argumentoH,
        familia: 'resultado',
        mercado: mercadoH,
        metrica: 'handicap',
        // La línea que se compara, no el hándicap: el rótulo ya dice "+0.5".
        linea: lineaCubrir,
        // El sentido real es "cubrir": se marca como `mas` porque así se
        // compara con la línea, pero NO es un "más de" de los que el directo
        // puede dar por cumplidos a media parte —un hándicap no se cierra hasta
        // el pitido final—, y por eso la métrica no está entre las que mira.
        sentido: 'mas',
        cuota,
        casa: casaId,
        precioReal: false,
        recomendado: recomendable('resultado', ev.aciertosL10),
        racha: ev.racha,
        aciertosL5: ev.aciertosL5,
        aciertosL10: ev.aciertosL10,
        aciertosL20: ev.aciertosL20,
        muestraL20: ev.muestraL20,
        media: ev.media,
        probabilidad: prob,
        ventaja,
        imagen: equipo.bandera,
        esBandera: true,
        nombres: [equipo.nombre],
      };
      if (!deResultado) {
        picks.push(pick);
      } else if (
        !mejorResultado ||
        pick.ventaja > mejorResultado.ventaja ||
        (pick.ventaja === mejorResultado.ventaja && pick.probabilidad > mejorResultado.probabilidad)
      ) {
        mejorResultado = pick;
      }
    }
  }
  if (mejorResultado) picks.push(mejorResultado);

  // -------------------------------------------------------- picks de partido
  // Historial del enfrentamiento: los partidos recientes de los dos equipos.
  // Mismo criterio que arriba: si en esta competición no hay muestra, se mira
  // lo que los dos equipos han hecho en el resto.
  const vistosPartido = new Set<string>();
  const delPartido = [...historialDe(local), ...historialDe(visitante)]
    .map(({ p }) => p)
    .filter((p) => (vistosPartido.has(p.id) ? false : (vistosPartido.add(p.id), true)))
    .sort((a, b) => b.fecha.localeCompare(a.fecha));

  if (delPartido.length >= 8) {
    for (const met of METRICAS_PARTIDO) {
      /*
       * Igual que en los picks de equipo: los totales de córners, remates y
       * tarjetas suman los dos lados, y un partido que vino sin detalle aporta
       * un cero falso. Fuera de la muestra. El total de goles no lo necesita.
       * El detalle de un partido se baja entero, así que basta mirar un lado.
       */
      const soloConDetalle = !SOLO_MARCADOR.has(met.clave);
      // Fuera también los que no tienen el dato (el descanso, que no siempre viene).
      const muestra = (
        soloConDetalle ? delPartido.filter((p) => tieneDetalle(p, true)) : delPartido
      ).filter((p) => Number.isFinite(met.valor(p)));
      if (muestra.length < 8) continue;
      const valores = muestra.map(met.valor);
      const mediaCompeticion = mediaDeLaCompeticion(
        competicionId,
        t.partidos,
        `pt-${met.clave}-${soloConDetalle ? 'det' : 'todo'}`,
        (p) => {
          const v = met.valor(p);
          return (soloConDetalle && !tieneDetalle(p, true)) || !Number.isFinite(v)
            ? { suma: 0, cuenta: 0 }
            : { suma: v, cuenta: 1 };
        },
        partido.fecha,
      );
      const siNo = met.clave === 'ambosMarcan';

      for (const l of met.lineas) {
        for (const sentido of ['mas', 'menos'] as const) {
          const ev = evalua(valores, l, sentido);
          if (ev.aciertosL10 < 7) continue;
          const prob = probabilidad(ev.aciertosL10, ev.aciertosL20, ev.muestraL20, ev.aciertosL40, ev.muestraL40);
          const id = `${partidoId}-partido-${met.clave}-${l}-${sentido}`;
          const mediaPropia = valores.reduce((a, b) => a + b, 0) / Math.max(1, valores.length);
          const pMercado = siNo
            ? probMercadoSiNo(mediaCompeticion, mediaPropia)
            : probMercadoEquipo(met.clave, l, mediaCompeticion, mediaPropia);
          const cuota = precioDe(sentido === 'mas' ? pMercado : 1 - pMercado, casaId, id);
          const ventaja = Number(((prob - 1 / cuota) * 100).toFixed(1));
          const casa = casaId;
          if (!admisible(cuota, ventaja, sentido)) continue;

          const mercadoP = siNo
            ? `Ambos marcan: ${sentido === 'mas' ? 'Sí' : 'No'}`
            : `${sentido === 'mas' ? 'Más' : 'Menos'} de ${linea(l)} ${met.mercado}`;
          const argumentoP = siNo
            ? sentido === 'mas'
              ? `Marcaron los dos equipos en ${ev.aciertosL10} de los últimos 10 partidos de ${local.nombre} y ${visitante.nombre}.`
              : `En ${ev.aciertosL10} de los últimos 10 partidos de ${local.nombre} y ${visitante.nombre} al menos uno se quedó sin marcar.`
            : `Promedio combinado: ${coma(ev.media)} ${met.mercado}. ${sentido === 'mas' ? 'Más' : 'Menos'} de ${linea(l)} acierta ${ev.aciertosL10 * 10}% en los últimos 10 partidos.`;

          picks.push({
            id,
            partidoId,
            competicionId: compReal,
            sujeto: 'partido',
            sujetoId: partidoId,
            titulo: `${local.nombre} vs ${visitante.nombre}`,
            contexto,
            /*
             * Sin el "X% de ventaja" del final.
             *
             * Esa ventaja está medida contra el precio que pone el propio
             * modelo —de estos mercados no hay cuota publicada—, así que es el
             * modelo dándose la razón. Se quitó de las tarjetas y de la ficha,
             * pero seguía escrita aquí dentro, en el texto del pick, que es
             * justo donde más se lee.
             */
            argumento: argumentoP,
            familia: met.familia,
            mercado: mercadoP,
            metrica: met.clave,
            linea: l,
            sentido,
            cuota,
            casa,
            precioReal: false,
            recomendado: recomendable(met.familia, ev.aciertosL10),
            racha: ev.racha,
            aciertosL5: ev.aciertosL5,
            aciertosL10: ev.aciertosL10,
            aciertosL20: ev.aciertosL20,
            muestraL20: ev.muestraL20,
            media: ev.media,
            probabilidad: prob,
            ventaja,
            imagen: `${local.bandera}${visitante.bandera}`,
            esBandera: true,
            nombres: [local.nombre, visitante.nombre],
          });
        }
      }
    }

    // 1X2: sale del modelo de goles, no del historial. Solo si hay cuotas de
    // verdad: los partidos que vienen de ESPN no traen precios, y sin ellos
    // salia "NaN%" y una cuota de 0.00 en la tarjeta.
    const hayCuotas =
      partido.cuotas.local > 1 && partido.cuotas.empate > 1 && partido.cuotas.visitante > 1;
    const implicita = (c: number) => 1 / c;
    const opciones: {
      nombre: string;
      cuota: number;
      prob: number;
      /** De quien habla la opcion. Sin esto la racha era siempre la del local. */
      tipo:
        | 'local'
        | 'empate'
        | 'visitante'
        | 'local-o-empate'
        | 'visitante-o-empate';
    }[] = [
      // El nombre entero del club, no las siglas: "Gana GUC" no lo entiende
      // nadie, y este texto se lee también en el argumento y en el historial.
      { nombre: `Gana ${local.nombre}`, cuota: partido.cuotas.local, prob: implicita(partido.cuotas.local), tipo: 'local' },
      { nombre: 'Empate', cuota: partido.cuotas.empate, prob: implicita(partido.cuotas.empate), tipo: 'empate' },
      { nombre: `Gana ${visitante.nombre}`, cuota: partido.cuotas.visitante, prob: implicita(partido.cuotas.visitante), tipo: 'visitante' },

      /*
       * Doble oportunidad: gana o empata.
       *
       * Es el mercado para cuando un equipo se ve por encima pero no como para
       * fiarse de la victoria seca. Las casas lo ofrecen siempre y no hacía
       * falta ningún dato nuevo: sale de las mismas tres cuotas.
       *
       * La cuota de dos resultados excluyentes es (c1 × c2) / (c1 + c2). No es
       * una aproximación: con cuotas de 2,00 y 3,00 la probabilidad conjunta es
       * 1/2 + 1/3 = 0,833, y 1 / 0,833 son exactamente los 1,20 que da la
       * fórmula. Hereda el margen de las cuotas de las que sale, así que no
       * inventa valor donde no lo hay.
       *
       * Pagan poco por definición —cubren dos de los tres resultados— y por eso
       * pocos pasarán el corte de ventaja. Los que pasen serán los buenos.
       */
      {
        nombre: `${local.nombre} gana o empata`,
        cuota: dobleOportunidad(partido.cuotas.local, partido.cuotas.empate),
        prob: implicita(partido.cuotas.local) + implicita(partido.cuotas.empate),
        tipo: 'local-o-empate',
      },
      {
        nombre: `${visitante.nombre} gana o empata`,
        cuota: dobleOportunidad(partido.cuotas.visitante, partido.cuotas.empate),
        prob: implicita(partido.cuotas.visitante) + implicita(partido.cuotas.empate),
        tipo: 'visitante-o-empate',
      },
      /*
       * "Gana uno de los dos (sin empate)" salió de aquí: ninguna casa la
       * ofrece como mercado —el usuario lo confirmó revisando varias—, así
       * que no tenía con qué cuota compararse en la vida real. Quedan solo
       * las dos dobles oportunidades que sí se pueden apostar.
       */
    ];
    /*
     * Normalizar solo con los tres resultados básicos.
     *
     * Las dobles oportunidades se solapan con ellos: "gana o empata" contiene
     * "gana" y contiene "empata". Meterlas en la suma daría un total del 200% y
     * hundiría todas las probabilidades a la mitad.
     */
    const suma = opciones
      .filter((o) => o.tipo === 'local' || o.tipo === 'empate' || o.tipo === 'visitante')
      .reduce((a, b) => a + b.prob, 0);
    for (const op of hayCuotas ? opciones : []) {
      const prob = op.prob / suma;
      if (prob < 0.34) continue;
      const id = `${partidoId}-1x2-${op.nombre}`;
      /*
       * El historial del equipo del que habla el pick, y de lo que dice.
       *
       * Antes miraba siempre las victorias del LOCAL, fuera cual fuera la
       * opción: en "Gana Lecce" enseñaba lo que hizo el Palermo, y en "Empate"
       * enseñaba victorias en vez de empates. El resultado eran barras que no
       * tenían nada que ver con el pick que acompañaban —un "0 de 10" debajo de
       * un pick recomendado— y no había forma de que cuadraran.
       */
      const equipoDeLaOpcion =
        op.tipo === 'visitante' || op.tipo === 'visitante-o-empate' ? visitante : local;
      const gano = delPartido
        .filter((p) => p.localId === equipoDeLaOpcion.id || p.visitanteId === equipoDeLaOpcion.id)
        .slice(0, 10)
        .map((p) => {
          const empate = p.golesLocal === p.golesVisitante;
          const ganoEl =
            p.localId === equipoDeLaOpcion.id
              ? p.golesLocal > p.golesVisitante
              : p.golesVisitante > p.golesLocal;
          if (op.tipo === 'empate') return empate;
          // En la doble oportunidad "acertar" es que se diera cualquiera de las
          // dos cosas que cubre, no solo la victoria.
          if (op.tipo === 'local-o-empate' || op.tipo === 'visitante-o-empate')
            return ganoEl || empate;
          return ganoEl;
        });

      /*
       * La probabilidad sale de datos reales, no de un número al azar.
       *
       * Aquí había un `prob * rnd.rango(1.0, 1.12)`: se inflaba la probabilidad
       * del mercado hasta un 12% con un número aleatorio, y de esa diferencia
       * inventada nacía la "ventaja" que decidía si el pick se publicaba y qué
       * tan arriba salía. Es decir, había picks recomendados por puro azar.
       *
       * Ahora se cruzan dos cosas que sí son datos: lo que el mercado dice —el
       * precio publicado, sin su margen— y lo que ha hecho el equipo de verdad
       * en sus últimos partidos. A partes iguales: el historial solo tiene diez
       * partidos y por sí solo se dispara, y el precio solo no aporta ninguna
       * ventaja porque es justo contra lo que se compara.
       */
      const muestra = gano.length;
      // Sin una muestra mínima no se afirma nada, como en el resto de mercados.
      if (muestra < 6) continue;
      const aciertos = gano.filter(Boolean).length;
      const tasa = aciertos / muestra;
      // Se encoge hacia el 50% cuanto menor es la muestra: seis partidos no
      // dicen lo mismo que veinte.
      const peso = Math.min(1, muestra / 10);
      const historica = 0.5 + (tasa - 0.5) * (0.55 + 0.45 * peso);
      const ajustada = Math.min(0.9, Math.max(0.1, prob * 0.5 + historica * 0.5));
      const ventaja = Number(((ajustada - implicita(op.cuota)) * 100).toFixed(1));
      if (ventaja < 1) continue;

      picks.push({
        id,
        partidoId,
        // La liga real del partido, no la que se esté mirando: con "Todas"
        // activa este pick decía "Todas" en vez de "Liga MX".
        competicionId: compReal,
        sujeto: 'partido',
        sujetoId: partidoId,
        titulo: `${local.nombre} vs ${visitante.nombre}`,
        contexto,
        // Sin mencionar la cuota: la app no enseña precios, ni siquiera en el texto.
        argumento:
          `${op.nombre === 'Empate' ? 'El empate' : op.nombre.replace('Gana ', 'La victoria de ')}` +
          ` tiene un ${(ajustada * 100).toFixed(0)}% de probabilidad según el modelo, ` +
          `y se dio en ${gano.filter(Boolean).length} de los últimos ${gano.length} partidos.`,
        familia: 'resultado',
        mercado: op.nombre,
        metrica: '1x2',
        linea: 0,
        sentido: 'si',
        cuota: op.cuota,
        // El sello es el de quien publicó ese precio, no el de la casa que el
        // usuario tenga seleccionada.
        casa: partido.cuotas.casaResumen ?? casaId,
        // El 1X2 sí sale de una cuota publicada: por eso hay picks de 1X2
        // solo cuando el partido trae precios.
        precioReal: true,
        /*
         * El 1X2 se recomienda con el mismo liston, pero su ventaja es la mas
         * fiable de todas: se mide contra un precio que alguien publico, no
         * contra uno que calcula la propia app.
         */
        recomendado: gano.filter(Boolean).length >= 8,
        racha: gano,
        aciertosL5: gano.slice(0, 5).filter(Boolean).length,
        aciertosL10: gano.filter(Boolean).length,
        aciertosL20: gano.filter(Boolean).length,
        muestraL20: gano.length,
        media: ajustada * 100,
        probabilidad: ajustada,
        ventaja,
        imagen: `${local.bandera}${visitante.bandera}`,
        esBandera: true,
        nombres: [local.nombre, visitante.nombre],
      });
    }
  }

  // Ordena por lo que la app llama "valor": ventaja ponderada por acierto.
  const fama = (p: Pick) =>
    p.sujeto === 'jugador'
      ? (t.porJugador.get(p.sujetoId)?.nivel ?? 70)
      : p.sujeto === 'equipo'
        ? (t.porEquipo.get(p.sujetoId)?.fuerza ?? 70)
        : Math.max(local.fuerza, visitante.fuerza);
  picks.sort((a, b) => valor(b, fama(b)) - valor(a, fama(a)));

  // De cada metrica se queda la mejor linea, y de cada sujeto como mucho dos
  // picks: si no, la lista es el mismo delantero repetido cinco veces.
  const vistas = new Set<string>();
  const porSujeto = new Map<string, number>();
  /*
   * El "Gana" o "Gana o empata" del partido (hay uno como mucho) tiene su
   * hueco aparte. Si no, el tope de dos por equipo lo tiraba casi siempre: el
   * equipo ya tenía dos picks de córners o de remates por delante, y el pick
   * más fácil de entender de todos no llegaba nunca a la lista.
   */
  const esDeResultado = (p: Pick) => p.metrica === 'handicap' && Math.abs(p.linea) === 0.5;
  const reservadas = new Set(picks.filter(esDeResultado).map((p) => `${p.sujetoId}|${p.metrica}`));
  const limpios = picks.filter((p) => {
    const metricaClave = `${p.sujetoId}|${p.metrica}`;
    if (esDeResultado(p)) {
      vistas.add(metricaClave);
      return true;
    }
    if (vistas.has(metricaClave) || reservadas.has(metricaClave)) return false;
    const cuantos = porSujeto.get(p.sujetoId) ?? 0;
    if (cuantos >= 2) return false;
    vistas.add(metricaClave);
    porSujeto.set(p.sujetoId, cuantos + 1);
    return true;
  });

  /*
   * Las 3 primeras de cada competición son gratis; el resto pide Scout Pro si
   * esa competición es de pago.
   *
   * Se mira la competición del pick y no la de la pantalla a propósito: con
   * "Todas" activa la lista mezcla ligas, y si se mirara la de la pantalla
   * —que es gratuita por definición, no es un torneo— el candado se caería y
   * la app entera quedaría abierta. El recuento también va por competición:
   * si no, en "Todas" solo las tres primeras de la lista entera serían libres.
   */
  limpios.forEach((p) => {
    const suya = p.competicionId;
    /*
     * El candado va por liga, no por tipo de pick.
     *
     * Las cuatro gratuitas se ven enteras: picks de jugador, de equipo y de
     * partido. En el resto se enseñan los tres primeros como muestra y lo
     * demás pide Scout Pro —pero se enseña igual, con el candado puesto: la
     * gracia es que el usuario vea que hay análisis ahí y sepa qué compra.
     */
    const comprada = !!libres && (libres.has('*') || libres.has(suya));
    /*
     * O la liga es gratuita, o está comprada. No hay término medio.
     *
     * Antes se regalaban los tres primeros picks de cada competición como
     * muestra. Fuera: las cinco ligas libres ya son la muestra, y son ligas
     * enteras —Champions, Premier, LaLiga, Liga MX y Brasileirão—, no tres
     * tarjetas sueltas. Con el aperitivo puesto en todas partes, el resto
     * dejaba de valer la pena pagarlo.
     */
    p.pro = !competicion(suya).gratis && !comprada;
  });

  // La fecha del partido viaja con el pick: las pantallas ordenan por ella y
  // asi no tienen que buscar el partido de cada tarjeta en cada reordenacion.
  for (const p of limpios) p.cuando = partido.fecha;

  CACHE.set(clave, limpios);
  return limpios;
}

/** Partidos de una competicion que aun se pueden analizar. */
export function partidosAbiertos(competicionId: string): Partido[] {
  /*
   * Lo que viene, nunca lo que ya empezó. No basta con mirar el estado: un
   * partido importado hace días sigue guardado como "previa" aunque ya se haya
   * jugado, y colarlo aquí gasta un hueco de la portada en un partido que ya
   * no se puede apostar.
   *
   * El margen son cinco minutos, no tres horas. Con tres horas un partido que
   * habia empezado hacia dos seguia dando picks en la portada, y solo
   * desaparecia cuando llegaba el estado en vivo de ESPN unos segundos
   * despues: quien abria la app veia primero partidos ya jugados. Un pick de
   * un partido en marcha no sirve —ninguna casa lo paga—, asi que el propio
   * reloj basta para descartarlo.
   *
   * Los cinco minutos son para los horarios que bailan entre fuentes: sin
   * ellos, un partido a punto de empezar podria caerse de la lista antes de
   * tiempo.
   */
  const corte = Date.now() - 5 * 60_000;
  return temporada(competicionId)
    .partidos.filter((p) => {
      if (p.estado === 'finalizado') return false;
      // Tambien el que ya rueda: un partido en marcha no da picks apostables,
      // y antes se colaba por aqui saltandose el corte de la linea siguiente.
      if (p.estado === 'en_curso' || p.estado === 'descanso') return false;
      return new Date(p.fecha).getTime() >= corte;
    })
    .sort((a, b) => a.fecha.localeCompare(b.fecha));
}

/**
 * Cuantas tarjetas tiene que haber en la portada como minimo. Abrir la app y
 * encontrarse tres picks da sensacion de vacio aunque los tres sean buenos.
 */
const MINIMO_PORTADA = 22;

/**
 * Cuántos días por delante mira la portada.
 *
 * Ocho cubren la jornada de esta semana y la del fin de semana siguiente, que
 * es lo que alguien puede apostar de verdad hoy. Más allá, la racha de un
 * equipo dentro de un mes no la sabe nadie.
 */
const DIAS_DE_PORTADA = 8;

/** Partidos que se analizan como mínimo, aunque la ventana salga vacía. */
const MINIMO_PARTIDOS = 30;

/** Picks destacados de toda una competicion. */
/**
 * La portada, calculada por trozos para no congelar la pantalla.
 *
 * Analizar un partido cuesta unos 70 ms, y la portada mira cuarenta: casi tres
 * segundos en los que el navegador no responde a nada, porque JavaScript no
 * tiene hilos. Eso es lo que hacía que la app pareciera colgada al abrirla con
 * "Todas".
 *
 * Partiendo el trabajo, entre partido y partido se le devuelve el turno al
 * navegador para que atienda toques y repinte. Cada `yield` entrega la lista
 * como esté: aparecen unos cuantos picks enseguida y la lista se va llenando,
 * que se siente mucho más rápido que verlos todos de golpe al final.
 *
 * La versión de una tanda sigue existiendo justo debajo, para el backtest y
 * para todo lo que no dibuja nada y sí quiere el resultado entero.
 */
/**
 * La portada de una tanda, para todo lo que no dibuja: el backtest y las
 * pantallas que ya tienen los datos en memoria.
 *
 * Consume el generador de golpe. Misma lógica, mismo resultado.
 */
export function picksDeCompeticion(
  competicionId: string,
  casaId: string,
  limite = 60,
  libres?: Set<string>,
): Pick[] {
  const trozos = picksDeCompeticionPorTrozos(competicionId, casaId, limite, libres);
  let paso = trozos.next();
  while (!paso.done) paso = trozos.next();
  return paso.value;
}

/**
 * La portada, calculada por trozos para no congelar la pantalla.
 *
 * Analizar un partido cuesta unos 70 ms, y la portada mira cuarenta: casi tres
 * segundos en los que el navegador no responde a nada, porque JavaScript no
 * tiene hilos. Eso es lo que hacía que la app pareciera colgada al abrirla con
 * "Todas" activa.
 *
 * Partiendo el trabajo, entre trozo y trozo se le devuelve el turno al
 * navegador para que atienda toques y repinte. Cada entrega trae la lista como
 * esté: aparecen unos cuantos picks enseguida y se va llenando, que se siente
 * mucho más rápido que verlos todos de golpe al final aunque el reloj diga lo
 * contrario.
 */
/**
 * Lo que entrega cada trozo: los picks que ya hay y por dónde va el análisis.
 *
 * El recuento no es decorativo. Con "Todas" son cien partidos y varios segundos
 * de cálculo, y una pantalla que solo dice "analizando" mientras tanto no se
 * distingue de una app colgada: lo que hace que la espera se aguante es ver el
 * número subir.
 */
export interface AvancePortada {
  picks: Pick[];
  /** Partidos ya analizados. */
  hechos: number;
  /** Partidos que se van a analizar en total. */
  total: number;
}

export function* picksDeCompeticionPorTrozos(
  competicionId: string,
  casaId: string,
  limite = 60,
  /*
   * Las competiciones que el usuario tiene compradas. El comodín "*" en el
   * conjunto significa que las tiene todas.
   *
   * Llega como argumento y no se consulta aquí porque esto es una función de
   * datos, no un componente: los derechos viven en un proveedor de React y
   * solo las pantallas pueden leerlos. Sin este dato el candado se cerraría
   * igual sobre lo que el usuario ya ha pagado.
   */
  libres?: Set<string>,
  /*
   * Tres partidos por trozo: unos 200 ms de calculo entre respiro y respiro.
   * Con cinco los tirones se notaban al desplazar; con uno solo, el ir y venir
   * al navegador cuesta mas que el propio calculo.
   */
  porTrozo = 3,
  /*
   * Cuántos partidos se analizan como mucho.
   *
   * En un PC da igual, pero en el móvil "Todas" son los partidos de HOY de
   * cincuenta y dos competiciones —cien o más— y analizarlos todos de golpe
   * antes de enseñar nada (el bloque `deAhora`) congela el teléfono varios
   * segundos. Con un tope bajo se analizan los más cercanos y basta: la portada
   * abre con los mejores picks de hoy y mañana, que es lo que se mira. Sin tope
   * (el PC) se analiza todo.
   */
  topePartidos?: number,
): Generator<AvancePortada, Pick[], void> {
  /*
   * Se miran los cuarenta partidos más cercanos, no los catorce de antes.
   * Según van terminando los de hoy, sus picks se retiran de la portada; con
   * un cuenco corto la lista se quedaba en tres tarjetas un domingo por la
   * tarde en vez de pasar a los partidos de mañana. El tope de la lista lo
   * pone `limite`, así que ampliar el cuenco no alarga la portada: solo evita
   * que se quede sin material.
   */
  /*
   * Y se paran en cuanto hay material de sobra.
   *
   * Analizar un partido cuesta unos 70 ms: cuarenta son casi tres segundos con
   * el navegador congelado, porque JavaScript no tiene hilos y mientras calcula
   * la página no responde a nada. Con "Todas" activa eso es lo que hacía que se
   * quedara colgada al abrir.
   *
   * La portada enseña `limite` tarjetas. Seguir analizando partidos cuando ya
   * hay cinco veces esa cantidad no cambia lo que se ve: solo cuesta tiempo.
   */
  /*
   * Los partidos de los próximos días, no los de toda la temporada.
   *
   * La portada llegó a abrir con picks de partidos de octubre: impecables de
   * racha, pero no sirven para nada hoy. Y analizar el calendario entero —más
   * de doscientos partidos en algunas ligas— es trabajo tirado, que en un móvil
   * se nota.
   *
   * Se mira una ventana de días. Que dentro de ella haya partidos sin ningún
   * pick da igual: es preferible eso a llenar la lista con encuentros que nadie
   * puede apostar todavía.
   *
   * El mínimo es la red de seguridad: en un parón de selecciones o entre
   * jornadas la ventana puede quedarse vacía, y entonces se cogen los más
   * cercanos aunque caigan más lejos.
   */
  const abiertos = partidosAbiertos(competicionId);
  const hasta = Date.now() + DIAS_DE_PORTADA * 86400000;
  const proximos = abiertos.filter((p) => new Date(p.fecha).getTime() <= hasta);
  const ventana = proximos.length >= MINIMO_PARTIDOS ? proximos : abiertos.slice(0, MINIMO_PARTIDOS);
  // El tope, si viene, se queda con los más cercanos (la lista ya va por fecha).
  const partidos = topePartidos ? ventana.slice(0, topePartidos) : ventana;
  const t = temporada(competicionId);
  const todos: Pick[] = [];

  /*
   * Cómo se ordena la portada. **Este es el criterio que manda.**
   *
   * Primero los recomendados —los que el backtest respalda—, después por racha
   * de aciertos, y solo entonces por valor. Así lo que casi siempre acierta
   * queda arriba, que es lo que uno viene a mirar, y lo demás sigue disponible
   * más abajo en vez de desaparecer.
   *
   * Va definido antes del bucle porque cada entrega parcial sale ya ordenada:
   * si se entregaran en el orden en que se calculan, las primeras tarjetas
   * cambiarían de sitio al llegar las siguientes y la lista bailaría delante de
   * quien la está leyendo.
   */
  const famaDe = (p: Pick) =>
    p.sujeto === 'jugador'
      ? (t.porJugador.get(p.sujetoId)?.nivel ?? 70)
      : p.sujeto === 'equipo'
        ? (t.porEquipo.get(p.sujetoId)?.fuerza ?? 70)
        : 78;

  /*
   * Lo que se juega antes, primero.
   *
   * Sin esto, un pick de 10/10 de un partido de dentro de dos meses se ponía
   * por delante del de esta tarde: la portada abría con partidos de octubre,
   * que no sirven para nada hoy. Se agrupa por cercanía y dentro de cada grupo
   * manda la calidad, en vez de ordenar por fecha exacta —que hundiría un
   * 10/10 de mañana por debajo de un 7/10 de hoy—.
   */
  const inicioDeHoy = new Date();
  inicioDeHoy.setHours(0, 0, 0, 0);
  const cercania = (p: Pick) => {
    const cuando = new Date(t.porPartido.get(p.partidoId)?.fecha ?? 0).getTime();
    const dias = (cuando - inicioDeHoy.getTime()) / 86400000;
    if (dias < 1) return 0; // hoy
    if (dias < 2) return 1; // mañana
    if (dias < 4) return 2;
    if (dias < 8) return 3; // esta semana
    if (dias < 15) return 4;
    return 5; // más allá: existe, pero al final
  };

  /*
   * Arriba, lo que más probabilidad tiene de ganar.
   *
   * Antes decidía `valor()`, que multiplica la ventaja sobre el precio por la
   * fama del jugador o del equipo: un pick de un crack con poca probabilidad se
   * ponía por delante de uno casi seguro de un equipo desconocido. La fama no
   * hace que un pick entre.
   *
   * Ahora manda la probabilidad —que sale de la racha real y se encoge cuando
   * la muestra es corta—, y solo con dos picks igual de probables desempata el
   * resto. La cercanía sigue por delante de todo: un 90% de dentro de un mes no
   * le sirve a nadie hoy.
   */
  const mejorPrimero = (a: Pick, b: Pick) =>
    cercania(a) - cercania(b) ||
    b.probabilidad - a.probabilidad ||
    b.aciertosL10 - a.aciertosL10 ||
    valor(b, famaDe(b)) - valor(a, famaDe(a));

  /*
   * Reparte para que la portada no sea diez veces lo mismo.
   *
   * Con el orden puro por calidad, el hándicap se comía la parte de arriba
   * —hay uno por equipo y por línea, y muchos salen 10/10— y aparecían dos
   * picks seguidos del mismo equipo. Aquí no se descarta nada: lo que excede
   * el cupo baja al final de la lista, así que sigue estando todo, pero lo
   * primero que se ve es variado.
   */
  const reparte = reparteVariedad;

  /*
   * Lo que ya se ha entregado NO se vuelve a mover.
   *
   * Antes cada entrega parcial reordenaba la lista entera, asi que mientras
   * alguien leia —o se desplazaba— las tarjetas cambiaban de sitio bajo el
   * dedo: la pantalla "saltaba" sola cada vez que entraba un trozo nuevo.
   *
   * Ahora lo entregado se queda quieto y lo nuevo se añade por detras. Como los
   * partidos se recorren del mas cercano al mas lejano, lo que entra despues es
   * justo lo que va mas abajo: el orden por fecha se mantiene sin tener que
   * rehacerlo.
   */
  const entregados: Pick[] = [];
  const yaEntregado = new Set<string>();

  /** Añade lo nuevo, ordenado y repartido entre si, detras de lo que ya habia. */
  const acumula = () => {
    const nuevos = todos.filter((x) => !yaEntregado.has(x.id));
    if (!nuevos.length) return;
    for (const x of reparte(nuevos.sort(mejorPrimero))) {
      yaEntregado.add(x.id);
      entregados.push(x);
    }
  };

  /*
   * Lo de hoy y mañana, entero y de una vez, antes de enseñar nada.
   *
   * Es lo que el usuario ve al abrir, asi que tiene que salir ya ordenado y
   * completo: si se entregara a trozos, las primeras tarjetas —las mas
   * miradas— serian las que mas bailarian. Son pocos partidos, asi que
   * calcularlos juntos no se nota.
   */
  const deAhora = partidos.filter((x) => {
    const cuando = new Date(x.fecha).getTime();
    return cuando - inicioDeHoy.getTime() < 2 * 86400000;
  });
  const masTarde = partidos.filter((x) => !deAhora.includes(x));

  for (const p of deAhora) {
    for (const pick of picksDePartido(competicionId, p.id, casaId, libres)) todos.push(pick);
  }
  acumula();
  const tope = Math.max(limite, MINIMO_PORTADA);
  /*
   * Se entrega siempre, aunque todavia no haya ni un pick: esta primera entrega
   * es la que le dice a la pantalla cuantos partidos hay por delante, y sin ella
   * la barra de carga no tendria de donde sacar el total.
   */
  let hechos = deAhora.length;
  yield { picks: entregados.slice(0, tope), hechos, total: partidos.length };

  let desdeElUltimoTrozo = 0;
  for (const p of masTarde) {
    /*
     * Entran TODOS los picks del partido, recomendados o no. `picksDePartido`
     * ya limita a dos por sujeto dentro de cada partido, asi que esto no llena
     * la lista con diez lineas del mismo jugador.
     */
    for (const pick of picksDePartido(competicionId, p.id, casaId, libres)) todos.push(pick);

    /*
     * Cada pocos partidos se entrega lo que hay y se cede el turno: aqui es
     * donde el navegador recupera el control para atender toques y repintar.
     */
    desdeElUltimoTrozo++;
    hechos++;
    if (desdeElUltimoTrozo >= porTrozo) {
      desdeElUltimoTrozo = 0;
      acumula();
      yield { picks: entregados.slice(0, tope), hechos, total: partidos.length };
    }
  }
  /*
   * Y al terminar se entrega lo mismo que se venia entregando, con lo ultimo
   * añadido detras.
   *
   * Aqui habia un `todos.sort(...)` que reordenaba la lista entera: justo al
   * final del calculo, cuando el usuario ya llevaba un rato leyendo, todo
   * cambiaba de sitio de golpe. Era el salto mas desconcertante de los tres,
   * porque llegaba sin que nada lo anunciara.
   */
  acumula();
  return entregados.slice(0, tope);
}

export interface Opcion1x2 {
  nombre: string;
  cuota: number;
  /** Probabilidad del modelo (0-1). En las de valor, la ajustada del pick. */
  probModelo: number;
  /** Ventaja sobre el precio, en puntos. */
  ventaja: number;
  /** Si el modelo la recomienda: tiene ventaja de sobra sobre la cuota. */
  valor: boolean;
}

/**
 * Las opciones del 1X2 de un partido, PARA ENSEÑAR —no para el feed—.
 *
 * El feed solo publica lo que tiene ventaja (casi siempre la doble oportunidad
 * del equipo infravalorado), y por eso da la impresión de que solo existe ese
 * mercado. Esto devuelve las cinco que sí ofrecen las casas: gana local,
 * empate, gana visitante y las dos dobles oportunidades ("gana uno de los dos
 * sin empate" no la ofrece casi nadie, así que fuera). Cada una con su
 * probabilidad y su cuota, y marcada la que el modelo recomienda.
 *
 * La probabilidad de las que NO tienen valor es la que implica el propio precio
 * quitándole el margen de la casa —la estimación honesta del mercado—; la de
 * las que sí, la del modelo, que es justo la que las hace valor.
 */
export function desglose1x2(competicionId: string, partidoId: string, casaId: string): Opcion1x2[] {
  const t = temporada(competicionId);
  const partido = t.porPartido.get(partidoId);
  if (!partido) return [];
  const local = t.porEquipo.get(partido.localId);
  const visitante = t.porEquipo.get(partido.visitanteId);
  if (!local || !visitante) return [];
  const c = partido.cuotas;
  if (!c || !(c.local > 1 && c.empate > 1 && c.visitante > 1)) return [];

  const impl = (x: number) => 1 / x;
  // La suma de los tres básicos lleva el margen de la casa; se normaliza con
  // ella para que las probabilidades enseñadas sumen 100%.
  const suma = impl(c.local) + impl(c.empate) + impl(c.visitante);
  const norm = (p: number) => p / suma;

  const base = [
    { nombre: `Gana ${local.nombre}`, cuota: c.local, prob: norm(impl(c.local)) },
    { nombre: 'Empate', cuota: c.empate, prob: norm(impl(c.empate)) },
    { nombre: `Gana ${visitante.nombre}`, cuota: c.visitante, prob: norm(impl(c.visitante)) },
    {
      nombre: `${local.nombre} gana o empata`,
      cuota: dobleOportunidad(c.local, c.empate),
      prob: norm(impl(c.local) + impl(c.empate)),
    },
    {
      nombre: `${visitante.nombre} gana o empata`,
      cuota: dobleOportunidad(c.visitante, c.empate),
      prob: norm(impl(c.visitante) + impl(c.empate)),
    },
  ];

  // Las que el motor recomienda traen su probabilidad ajustada y su ventaja.
  const recomendados = new Map<string, Pick>();
  for (const p of picksDePartido(competicionId, partidoId, casaId, new Set(['*']))) {
    if (p.metrica === '1x2') recomendados.set(p.mercado, p);
  }

  return base
    .filter((o) => o.cuota > 1)
    .map((o) => {
      const rec = recomendados.get(o.nombre);
      return {
        nombre: o.nombre,
        cuota: o.cuota,
        probModelo: rec ? rec.probabilidad : o.prob,
        ventaja: rec ? rec.ventaja : Number(((o.prob - impl(o.cuota)) * 100).toFixed(1)),
        valor: !!rec,
      };
    });
}

/**
 * Los picks gratis: uno por día, abiertos para todo el mundo.
 *
 * Es el escaparate. Se enseñan sin cuenta y sin pagar, se comparten por
 * WhatsApp y al día siguiente se ve si entraron; lo demás está bajo llave. Por
 * eso tienen que ser LOS MISMOS para todos: si cada visita viera un pick
 * distinto, el enlace que alguien manda no llevaría a lo que él vio.
 *
 * Se eligen sin azar: de cada día, el pick recomendado con más ventaja, y a
 * igualdad de ventaja el de identificador menor. Mismos datos, mismos picks.
 *
 * ── Por qué varios días y no solo hoy ──────────────────────────────────────
 *
 * Esto se marca en la fila cuando el bot cocina, y hasta la cocinada siguiente
 * nadie lo vuelve a tocar. Un solo pick de hoy es verdad en el momento de
 * elegirlo y mentira en cuanto ese partido arranca: desde ahí la app se queda
 * sin escaparate hasta la pasada siguiente.
 *
 * Comprobado el 11 de diciembre de 2026 a las 02:49: el único marcado como
 * gratis era de un partido de las 20:00 del día anterior, ya jugado, y de los
 * 5.980 picks por delante no había ni uno abierto. Quien entrara a esa hora
 * —sin cuenta, desde un enlace compartido— no veía nada. Que es lo contrario
 * de para lo que está.
 *
 * Y el hueco entre pasadas no son cuatro horas: ese mismo día, GitHub dejó
 * CATORCE sin ejecutar ninguna (la anterior fue a las 15:07 del día 10 y la
 * siguiente no llegó; ver los horarios y el porqué en datos.yml). Con un
 * margen de horas no basta, porque el problema no es de horas: es que no se
 * sabe cuándo vuelve a cocinar.
 *
 * Así que se dejan abiertos los próximos tres días, uno por día. Aunque el bot
 * se calle tres días seguidos, quien llegue encuentra un pick gratis de un
 * partido que no ha empezado. Son tres regalados en vez de uno, de casi seis
 * mil: el escaparate vacío cuesta más que eso.
 */
export const DIAS_GRATIS = 3;

/*
 * Margen, y no "a partir de ahora mismo": un pick de un partido que empieza en
 * diez minutos no le sirve a nadie, ni para apostarlo ni para compartirlo.
 */
const MARGEN_GRATIS = 6 * 3600 * 1000;

const PICKS_GRATIS = new Map<string, Pick[]>();
cuandoCambienLosDatos(() => PICKS_GRATIS.clear());

export function picksGratis(casaId = 'medio'): Pick[] {
  const clave = `${new Date().toDateString()}|${casaId}`;
  const guardado = PICKS_GRATIS.get(clave);
  if (guardado !== undefined) return guardado;

  /*
   * Con el comodín: el gratis puede salir de cualquier competición, y el
   * candado se lo quita luego la propia app por ser este.
   *
   * Y SIN tope de lista, que es lo que no funcionaba en el primer intento.
   * `picksDeCompeticion` ordena por cercanía antes que por calidad —un 90% de
   * dentro de un mes no le sirve a nadie hoy—, así que con el tope de 80 los
   * ochenta salían todos de HOY: al agrupar por día no había más que un día y
   * se marcaba un gratis en vez de tres. Comprobado con los datos reales el 11
   * de diciembre de 2026: "Gratis (1 de 3 días)".
   *
   * Sin tope se analiza la ventana entera, que es justo lo que esta misma
   * pasada hace a continuación para cocinar los 5.500 picks: cuatro segundos.
   * Esto solo lo llama el cocinero, nunca la app —la app recibe la marca ya
   * puesta en la fila, ver picksServidor.ts—, así que aquí no hay teléfono que
   * congelar.
   */
  const todos = picksDeCompeticion(TODAS, casaId, Number.MAX_SAFE_INTEGER, new Set(['*']));

  // Agrupados por día natural. La clave va con ceros delante para que ordene
  // como fecha y no como texto ("2026-12-9" iría después de "2026-12-10").
  const porDia = new Map<string, Pick[]>();
  const desde = Date.now() + MARGEN_GRATIS;
  for (const p of todos) {
    /*
     * Nunca de una competición escondida. El gratis es lo primero que ve quien
     * llega y esas ligas no se venden ni se enseñan, así que la app las salta
     * (picksServidor.ts): si el cocinero gasta en una el gratis de un día, ese
     * día se queda sin escaparate igual.
     */
    if (SOLO_RELLENO.has(p.competicionId)) continue;
    const cuando = Date.parse(p.cuando ?? '');
    if (!Number.isFinite(cuando) || cuando < desde) continue;
    const d = new Date(cuando);
    const dia =
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-` +
      String(d.getDate()).padStart(2, '0');
    const suyos = porDia.get(dia);
    if (suyos) suyos.push(p);
    else porDia.set(dia, [p]);
  }

  const elegidos = [...porDia.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .slice(0, DIAS_GRATIS)
    .map(
      ([, delDia]) =>
        [...delDia].sort(
          (a, b) =>
            Number(b.recomendado) - Number(a.recomendado) ||
            b.ventaja - a.ventaja ||
            a.id.localeCompare(b.id),
        )[0],
    )
    .filter((p): p is Pick => !!p);

  PICKS_GRATIS.set(clave, elegidos);
  return elegidos;
}

/**
 * El primero de los gratis: el del partido más próximo que aún no ha empezado.
 * Es el que se enseña como "el pick gratis de hoy".
 */
export function pickDelDia(casaId = 'medio'): Pick | null {
  return picksGratis(casaId)[0] ?? null;
}

/*
 * Aquí había un `esPickDelDia(pickId)` que respondía "¿es este el gratis?".
 * Ya no hace falta y es mejor que no exista: desde que los picks los cocina el
 * bot, quien decide el candado es el servidor —la fila llega con `desbloqueado`
 * puesto, ver picksServidor.ts— y la app no tiene por qué recalcularlo.
 *
 * Seguía importado en dos pantallas sin que nadie lo llamara. Y era una
 * invitación peligrosa: por dentro cocina los picks de la ventana entera, así
 * que llamarlo una vez por tarjeta en una lista habría dejado el teléfono
 * clavado. Si algún día hace falta, se mira `pro` de la fila.
 */

/**
 * Los candidatos que se le ofrecen a la pantalla de comunidad.
 *
 * Aqui no se sabe cuantos guardados reales tiene cada uno —eso vive en el
 * servidor y lo pide la pantalla—, asi que se entregan ordenados por ventaja y
 * alli se reordenan por guardados. Antes se ordenaban por un numero de
 * guardados inventado por el generador, que ya no existe.
 */
export function picksComunidad(competicionId: string, casaId: string, limite = 40): Pick[] {
  const todos = picksDeCompeticion(competicionId, casaId, 200);
  return [...todos].sort((a, b) => b.ventaja - a.ventaja).slice(0, limite);
}

export { fechaCorta };
