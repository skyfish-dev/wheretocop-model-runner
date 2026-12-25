// Turns a photo into the vector that search by photo compares. The site and the indexer (model runner repo) run
// this same file, because a photo prepared in even a slightly different way lands in a slightly different place.
const { join } = require('node:path');
const model = require('./visual-model.json');

let loading;
function session() {
  loading ??= (async () => {
    const ort = require('onnxruntime-node');
    const options = { graphOptimizationLevel: 'all', executionMode: 'sequential', intraOpNumThreads: Number(process.env.VISUAL_THREADS) || 1 };
    return { ort, net: await ort.InferenceSession.create(process.env.VISUAL_MODEL || join(__dirname, '..', 'models', model.file), options) };
  })();
  loading.catch(() => { loading = undefined; });
  return loading;
}

// Raw RGB at the model's input size. Rejects anything sharp cannot decode as a still picture.
async function pixels(bytes) {
  const sharp = require('sharp');
  const { data, info } = await sharp(bytes, { limitInputPixels: 50_000_000, failOn: 'error' })
    .rotate().flatten({ background: '#fff' }).toColourspace('srgb')
    .resize(model.size, model.size, { fit: 'fill', kernel: 'cubic' }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  if (info.channels !== 3) throw Error('Unexpected colour channels: ' + info.channels);
  return data;
}

async function vectors(images) {
  const { ort, net } = await session();
  const area = model.size * model.size;
  const input = new Float32Array(images.length * 3 * area);
  images.forEach((rgb, n) => {
    for (let channel = 0; channel < 3; channel++) {
      const mean = model.mean[channel] * 255, scale = 1 / (model.std[channel] * 255), start = (n * 3 + channel) * area;
      for (let i = 0; i < area; i++) input[start + i] = (rgb[i * 3 + channel] - mean) * scale;
    }
  });
  const output = await net.run({ [net.inputNames[0]]: new ort.Tensor('float32', input, [images.length, 3, model.size, model.size]) });
  const { data, dims } = output[net.outputNames[0]];
  return images.map((_, n) => {
    const vector = Float32Array.from(data.subarray(n * dims[1], n * dims[1] + model.dimensions));
    const length = Math.hypot(...vector);
    if (!(length > 0) || !Number.isFinite(length)) throw Error('The model returned an empty vector');
    return vector.map(value => value / length);
  });
}

const toText = vector => '[' + Array.from(vector, value => value.toFixed(6)).join(',') + ']';

module.exports = { model, session, pixels, vectors, toText };
