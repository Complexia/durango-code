// One recording per utility process. Unloads the model and all native state
// on exit, including after a timeout or cancellation in the main process.
process.parentPort.once('message', async ({ data: { file, pcm } }) => {
  try {
    const { TranscribeModel } = await import('transcribe-cpp');
    const model = await TranscribeModel.load(file, { backend: 'cpu' });
    try {
      const audio = Float32Array.from(new Int16Array(pcm), sample => sample / 32768);
      const result = await model.transcribe(audio);
      process.parentPort.postMessage({ text: result.text });
    } finally {
      model.dispose();
    }
  } catch {
    process.parentPort.postMessage({ error: true });
  }
});
