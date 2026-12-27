// Runs the example shop behind the CLI and writes website/demo-data.json.
// All terminal output on the site and on the social card comes from these runs.
import { runCommand, writeDemoData } from './capture-helpers.mjs';
import { fromRepo, startShop, visit } from './shop.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function queryfall(args, expectedCode = 0) {
  const result = await runCommand(process.execPath, [fromRepo('dist/cli.js'), ...args]);
  if (result.code !== expectedCode) throw new Error(`queryfall ${args.join(' ')}: exit code ${result.code}\n${result.output}`);
  return result.output;
}

const shop = await startShop('--serial');
let banner;
let list;
let show;
let diff;
try {
  banner = shop.log();
  await visit('/orders');
  await visit('/orders?join');
  await visit('/checkout', 'POST');
  await sleep(200);
  list = await queryfall(['list']);
  show = await queryfall(['show', '3']);
  diff = await queryfall(['diff', '1', '2'], 1);
} finally {
  shop.stop();
}

const command = (text) => ({ type: 'command', text });
const output = (text) => ({ type: 'output', text });

await writeDemoData(fromRepo('website/demo-data.json'), {
  product: 'queryfall',
  tagline: 'See which queries, Redis commands and calls each request caused. Any stack.',
  install: 'npx queryfall run -- npm run dev',
  url: 'https://queryfall.pages.dev',
  accent: '#ffb454',
  og: { command: 'queryfall diff 1 2', text: diff },
  scenes: [
    {
      title: 'Start',
      caption: 'Put queryfall in front of the command you already use.',
      hold: 4500,
      steps: [command('queryfall run --serial -- node app.js'), output(banner)],
    },
    {
      title: 'List',
      caption: 'The first request ran the same query twelve times.',
      hold: 4500,
      steps: [command('queryfall list'), output(list)],
    },
    {
      title: 'Waterfall',
      caption: 'Every call of one request, in order, with how it was matched.',
      hold: 5500,
      steps: [command('queryfall show 3'), output(show)],
    },
    {
      title: 'Compare',
      caption: 'After the fix, one join replaces thirteen queries. Exit code 1 means the calls differ.',
      hold: 6000,
      steps: [command('queryfall diff 1 2'), output(diff)],
    },
  ],
});
