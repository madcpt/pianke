export function attributes(line) {
  const value = line.slice(line.indexOf(':') + 1);
  return Object.fromEntries([...value.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]+)/g)]
    .map(([, key, item]) => [key, item.replace(/^"|"$/g, '')]));
}

export function resolution(variant) {
  const [width = 0, height = 0] = (variant.RESOLUTION || '').split('x').map(Number);
  return { width, height };
}

export function bestVariant(variants) {
  const pixels = variant => {
    const { width, height } = resolution(variant);
    return width * height;
  };
  return variants.sort((a, b) => pixels(b) - pixels(a) || Number(b.BANDWIDTH) - Number(a.BANDWIDTH))[0];
}
