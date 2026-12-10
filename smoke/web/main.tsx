import { CandlestickSeries, createChart } from 'lightweight-charts';
import { StrictMode, useEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { Value } from 'typebox/value';
import { decimalToNumber } from '../../src/shared/schema.ts';
import { CandleListSchema, sampleCandles } from '../shared/schemas.ts';
import './style.css';

function App() {
  const container = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const chart = createChart(container.current!, { width: 600, height: 300 });
    // Та же схема, что на backend: данные проверяются до передачи в график.
    if (!Value.Check(CandleListSchema, sampleCandles)) throw new Error('Свечи не прошли схему');
    // Преобразование в number только для графика: в данных цены остаются строками.
    chart.addSeries(CandlestickSeries).setData(
      sampleCandles.map(({ time, open, high, low, close }) => ({
        time,
        open: decimalToNumber(open),
        high: decimalToNumber(high),
        low: decimalToNumber(low),
        close: decimalToNumber(close),
      })),
    );
    return () => chart.remove();
  }, []);

  return (
    <main className="p-4">
      <h1 className="text-2xl font-bold">MarketLab smoke</h1>
      <div ref={container} data-testid="chart" />
    </main>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
