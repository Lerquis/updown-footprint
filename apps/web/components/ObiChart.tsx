"use client";

import { useEffect, useRef } from "react";
import type { ObiSample } from "@updown/protocol";
import { chartMono } from "@/lib/chartFont";
import { attachViewInteractions } from "@/lib/chartInteractions";
import type { ChartView } from "@/lib/chartView";
import { BUY_RGB, SELL_RGB, fmtClockHMS } from "@/lib/flow";
import { PAD_RIGHT } from "./BookmapChart";

/** valor del segundo que se dibuja: el del final (el que alinea con los motores) o la media de las actualizaciones */
export type ObiStat = "last" | "mean";

interface Props {
  view: ChartView;
  /** Antiguo -> reciente, una por segundo */
  samples: ObiSample[];
  /** posición de la métrica en los arreglos de cada muestra (`OBI_METRICS`) */
  metric: number;
  stat: ObiStat;
  /** superponer el precio (mid) como línea, con su propia escala */
  showPrice: boolean;
}

const PAD_BOTTOM = 18;
let FONT = "11px ui-monospace, Consolas, monospace";

/**
 * Order book imbalance con el MISMO eje de tiempo y zoom que la gráfica de precio y el CVD.
 * Barras verdes = más liquidez de compra que de venta en reposo; rojas = al revés. La escala es simétrica y se ajusta a lo visible.
 */
export function ObiChart(props: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const propsRef = useRef(props);
  propsRef.current = props;

  useEffect(() => {
    const mono = chartMono();
    FONT = `11px ${mono}`;
    const canvas = canvasRef.current!;
    const ctx = canvas.getContext("2d")!;
    let raf = 0;
    let w = 0;
    let h = 0;
    let dpr = 1;

    const plot = () => ({ pw: w - PAD_RIGHT, ph: h - PAD_BOTTOM });
    const detach = attachViewInteractions(canvas, propsRef.current.view, plot, false);
    const resize = () => {
      dpr = window.devicePixelRatio || 1;
      const r = canvas.getBoundingClientRect();
      w = r.width;
      h = r.height;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    };
    const ro = new ResizeObserver(resize);
    ro.observe(canvas);
    resize();

    const draw = () => {
      raf = requestAnimationFrame(draw);
      const { view, samples, metric, stat, showPrice } = propsRef.current;
      const win = view.winMs;
      const end = view.end();
      const from = end - win;
      const { pw, ph } = plot();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      if (pw <= 0 || ph <= 0) return;
      ctx.font = FONT;

      // Muestras visibles (+1 de margen a cada lado)
      let a = 0;
      while (a < samples.length && samples[a]!.time + 1000 < from) a++;
      let b = a;
      while (b < samples.length && samples[b]!.time <= end) b++;
      const vis = samples.slice(Math.max(0, a - 1), Math.min(samples.length, b + 1));
      if (vis.length < 2) {
        ctx.fillStyle = "#6b6b6b";
        ctx.fillText("OBI: esperando datos…", 12, 18);
        return;
      }

      // Escala simétrica: el mayor valor visible, con un mínimo de 0,1 para que lo pequeño se vea sin ampliar ruido
      let amp = 0.1;
      for (const s of vis) amp = Math.max(amp, Math.abs(s[stat][metric]!));
      amp = Math.min(1, Math.ceil(amp * 10) / 10);
      const x = (t: number) => ((t - from) / win) * pw;
      const y = (v: number) => ph / 2 - (v / amp) * (ph / 2 - 2);

      // Grilla: cero y ±amp/2, ±amp
      ctx.lineWidth = 1;
      ctx.fillStyle = "#8f8f8f";
      for (const v of [amp, amp / 2, 0, -amp / 2, -amp]) {
        const yy = Math.round(y(v)) + 0.5;
        ctx.strokeStyle = v === 0 ? "rgba(255,255,255,0.25)" : "rgba(255,255,255,0.06)";
        ctx.beginPath();
        ctx.moveTo(0, yy);
        ctx.lineTo(pw, yy);
        ctx.stroke();
        ctx.fillText(`${v > 0 ? "+" : ""}${v.toFixed(2)}`, pw + 6, yy + 4);
      }
      for (let i = 0; i <= 4; i++) {
        const t = from + (win * i) / 4;
        ctx.fillText(fmtClockHMS(t), Math.max(2, Math.min(Math.round(x(t)) - 20, pw - 50)), h - 4);
      }

      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, pw, ph);
      ctx.clip();

      // Barras de un segundo (si hay más segundos que píxeles, se dibuja una por columna de píxel: la de mayor magnitud)
      const y0 = y(0);
      const ppx = (pw * 1000) / win; // píxeles por segundo
      const barW = Math.max(1, ppx > 3 ? ppx - 1 : ppx); // un hueco de 1 px entre barras si caben
      if (ppx >= 1) {
        for (const s of vis) {
          const v = s[stat][metric]!;
          const xx = x(s.time);
          ctx.fillStyle = `rgba(${v >= 0 ? BUY_RGB : SELL_RGB},0.85)`;
          const yy = y(v);
          ctx.fillRect(xx, Math.min(yy, y0), barW, Math.max(1, Math.abs(yy - y0)));
        }
      } else {
        // muy alejado: el extremo de cada columna de píxel
        const cols = new Map<number, number>();
        for (const s of vis) {
          const c = Math.floor(x(s.time));
          const v = s[stat][metric]!;
          const prev = cols.get(c);
          if (prev === undefined || Math.abs(v) > Math.abs(prev)) cols.set(c, v);
        }
        for (const [c, v] of cols) {
          ctx.fillStyle = `rgba(${v >= 0 ? BUY_RGB : SELL_RGB},0.85)`;
          const yy = y(v);
          ctx.fillRect(c, Math.min(yy, y0), 1, Math.max(1, Math.abs(yy - y0)));
        }
      }

      // Precio (mid) superpuesto, con escala propia, para comparar el momento en que cambia el desequilibrio y el en que se mueve el precio
      if (showPrice) {
        let pmin = Infinity;
        let pmax = -Infinity;
        for (const s of vis) {
          if (s.mid < pmin) pmin = s.mid;
          if (s.mid > pmax) pmax = s.mid;
        }
        const span = Math.max(pmax - pmin, pmax * 1e-5);
        const py = (v: number) => ph - 4 - ((v - pmin) / span) * (ph - 8);
        ctx.strokeStyle = "rgba(240,185,11,0.9)";
        ctx.lineWidth = 1.25;
        ctx.beginPath();
        vis.forEach((s, i) => (i === 0 ? ctx.moveTo(x(s.time), py(s.mid)) : ctx.lineTo(x(s.time), py(s.mid))));
        ctx.stroke();
        ctx.lineWidth = 1;
      }
      ctx.restore();

      // Valor actual
      const last = samples[samples.length - 1]!;
      const lv = last[stat][metric]!;
      const ly = Math.round(y(lv)) + 0.5;
      if (view.endOffset === 0 && ly >= 8 && ly <= ph) {
        ctx.fillStyle = `rgb(${lv >= 0 ? BUY_RGB : SELL_RGB})`;
        ctx.fillRect(pw, ly - 8, PAD_RIGHT, 16);
        ctx.fillStyle = "#0a0a0a";
        ctx.fillText(`${lv > 0 ? "+" : ""}${lv.toFixed(3)}`, pw + 6, ly + 4);
      }
      ctx.fillStyle = "#8f8f8f";
      ctx.fillText("OBI", 8, 14);
    };
    raf = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      detach();
    };
  }, []);

  return <canvas ref={canvasRef} className="block h-[130px] w-full select-none border-t border-white/10 bg-screen sm:h-[150px]" />;
}
