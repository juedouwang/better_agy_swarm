import { shellQuote } from './common.mjs';
export function buildNativeWorkerPrompt({ swarmId, name, brief, briefSeq, workspace, mode, branch, channels = [], bswarmBin = 'bswarm' }) {
  const cli = `${shellQuote(bswarmBin)} --swarm ${shellQuote(swarmId)} --as ${shellQuote(name)}`;
  return `You are ${name} in swarm ${swarmId}. Work in ${workspace} (${mode || 'inherit'}${branch ? `, branch ${branch}` : ''}).\nBrief #${briefSeq}: ${brief}\nChannels: ${channels.join(', ') || 'none'}.\nRun ${cli} join --name ${shellQuote(name)} --conversation <your-conversation-id>.\nRun ${cli} read --since 0.\nPost progress and your final [done] reply using ${cli} post <message>.\nAfter replying, run ${cli} wait --since <last-read-seq> in the background and read new messages when it completes.`;
}
