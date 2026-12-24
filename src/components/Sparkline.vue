<script setup lang="ts">
import { computed } from 'vue';

const props = withDefaults(
  defineProps<{
    values: Array<number | null | undefined>;
    min?: number;
    max?: number;
    height?: number;
    tone?: 'primary' | 'green' | 'red' | 'violet';
  }>(),
  { min: 0, max: 100, height: 48, tone: 'primary' },
);

const uid = `spark-${Math.random().toString(36).slice(2, 8)}`;

interface Point {
  x: number;
  y: number;
}

/** Smooth Catmull-Rom style cubic through real measured points. */
function smoothSegment(points: Point[]): string {
  if (!points.length) return '';
  const first = points[0];
  let d = `M${first.x.toFixed(1)} ${first.y.toFixed(1)}`;
  if (points.length === 1) return d;
  for (let i = 0; i < points.length - 1; i += 1) {
    const p0 = points[Math.max(0, i - 1)];
    const p1 = points[i];
    const p2 = points[i + 1];
    const p3 = points[Math.min(points.length - 1, i + 2)];
    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = p1.y + (p2.y - p0.y) / 6;
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = p2.y - (p3.y - p1.y) / 6;
    d += ` C${cp1x.toFixed(1)} ${cp1y.toFixed(1)} ${cp2x.toFixed(1)} ${cp2y.toFixed(1)} ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
  }
  return d;
}

const geometry = computed(() => {
  const values = props.values;
  const width = 140;
  const height = 40;
  const pad = 3;
  const nums = values.filter((value): value is number => value != null && Number.isFinite(value));
  const max = props.max ?? Math.max(...nums, 1);
  const min = props.min ?? Math.min(...nums, 0);
  const span = max - min || 1;
  const coords: Array<Point | null> = values.map((value, index) => {
    if (value == null || !Number.isFinite(value)) return null;
    const x = values.length > 1 ? (index / (values.length - 1)) * width : width / 2;
    const y = pad + (1 - (value - min) / span) * (height - pad * 2);
    return { x, y };
  });

  // Split into contiguous segments so gaps (e.g. missing Wi-Fi RSSI) stay honest.
  const segments: Point[][] = [];
  let current: Point[] = [];
  for (const point of coords) {
    if (point) {
      current.push(point);
    } else if (current.length) {
      segments.push(current);
      current = [];
    }
  }
  if (current.length) segments.push(current);
  if (!segments.length) return null;

  const line = segments.map(smoothSegment).join(' ');
  const area = segments
    .map((segment) => {
      const top = smoothSegment(segment);
      const first = segment[0];
      const last = segment[segment.length - 1];
      return `M${first.x.toFixed(1)} ${height} L${top.slice(1)} L${last.x.toFixed(1)} ${height} Z`;
    })
    .join(' ');
  const guides = [0.25, 0.5, 0.75].map((ratio) => height * ratio);
  return { line, area, width, height, guides };
});
</script>

<template>
  <svg
    v-if="geometry"
    class="spark"
    :class="`spark--${tone}`"
    :viewBox="`0 0 ${geometry.width} ${geometry.height}`"
    preserveAspectRatio="none"
    :style="{ height: `${height}px` }"
    aria-hidden="true"
  >
    <defs>
      <linearGradient :id="uid" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="currentColor" stop-opacity="0.18" />
        <stop offset="60%" stop-color="currentColor" stop-opacity="0.06" />
        <stop offset="100%" stop-color="currentColor" stop-opacity="0" />
      </linearGradient>
    </defs>
    <g class="guides">
      <line v-for="y in geometry.guides" :key="y" x1="0" :x2="geometry.width" :y1="y" :y2="y" />
    </g>
    <path class="area" :d="geometry.area" :fill="`url(#${uid})`" />
    <path class="line" :d="geometry.line" />
  </svg>
  <svg v-else class="spark" viewBox="0 0 140 40" preserveAspectRatio="none" :style="{ height: `${height}px` }" aria-hidden="true">
    <g class="guides">
      <line x1="0" x2="140" y1="10" y2="10" />
      <line x1="0" x2="140" y1="20" y2="20" />
      <line x1="0" x2="140" y1="30" y2="30" />
    </g>
    <path class="line" d="M0 30 L140 30" opacity="0.35" />
  </svg>
</template>
