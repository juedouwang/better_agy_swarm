import { shellQuote } from './common.mjs';

function psQuote(value) { return `'${String(value).replaceAll("'", "''")}'`; }
function isWindowsPath(value) { return typeof value === 'string' && (/^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\')); }

export function buildNativeWorkerPrompt({ swarmId, name, brief, briefSeq, workspace, mode, branch, channels = [], bswarmBin = 'bswarm' }) {
  const usePs = isWindowsPath(workspace) || isWindowsPath(bswarmBin);
  const cli = usePs
    ? `node ${psQuote(bswarmBin)} --swarm ${psQuote(swarmId)} --as ${psQuote(name)}`
    : `${shellQuote(bswarmBin)} --swarm ${shellQuote(swarmId)} --as ${shellQuote(name)}`;
  const quoteArg = usePs ? psQuote : shellQuote;
  return `You are ${name} in swarm ${swarmId}. Work in ${workspace} (${mode || 'inherit'}${branch ? `, branch ${branch}` : ''}).\nBrief #${briefSeq}: ${brief}\nChannels: ${channels.join(', ') || 'none'}.\nRun ${cli} join --name ${quoteArg(name)} --conversation <your-conversation-id>.\nRun ${cli} read --since 0.\nPost progress and your final [done] reply using ${cli} post <message>.\nAfter replying, run ${cli} wait --since <last-read-seq> in the background and read new messages when it completes.`;
}
