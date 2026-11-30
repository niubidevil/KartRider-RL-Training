export function liveMap(canvas, road) {
  const context = canvas.getContext('2d');
  const points = road.sections.flatMap(section => section.frames.map(frame => frame.position));
  const xs = points.map(point => point.x);
  const zs = points.map(point => point.z);
  const left = Math.min(...xs), right = Math.max(...xs);
  const top = Math.min(...zs), bottom = Math.max(...zs);
  const scale = Math.min((canvas.width - 28) / Math.max(1, right - left), (canvas.height - 28) / Math.max(1, bottom - top));
  const point = ({ x, z }) => [canvas.width / 2 + (x - (left + right) / 2) * scale,
    canvas.height / 2 + (z - (top + bottom) / 2) * scale];
  const trace = new Path2D();
  for (const [index, position] of points.entries()) {
    if (index) trace.lineTo(...point(position));
    else trace.moveTo(...point(position));
  }
  trace.closePath();
  const driven = [];
  let nextSample = 0;
  return state => {
    const location = point(state.position);
    if (state.timeMs >= nextSample) {
      driven.push(location);
      if (driven.length > 1024) driven.shift();
      nextSample = state.timeMs + 96;
    }
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.lineCap = context.lineJoin = 'round';
    context.strokeStyle = '#69839d';
    context.lineWidth = 3;
    context.stroke(trace);
    context.beginPath();
    if (driven.length) context.moveTo(...driven[0]);
    for (const coordinate of driven.slice(1)) context.lineTo(...coordinate);
    context.lineTo(...location);
    context.lineWidth = 2;
    context.strokeStyle = '#79d4ff';
    context.stroke();
    context.beginPath();
    context.arc(...location, 5, 0, Math.PI * 2);
    context.fillStyle = '#ffd177';
    context.fill();
  };
}
