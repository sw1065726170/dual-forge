// Local CLI stand-in. No account, network or paid requests.
const { createInterface } = require('node:readline');
const reply = value => console.log(JSON.stringify(value));
switch (process.argv[2]) {
  case '--version': console.log('desktop-fixture 1.0'); break;
  case 'models': console.log('gemini-4-neon-high Test'); break;
  case 'usage': reply({ fiveHour: { usedPercent: 13 } }); break;
  case 'app-server':
    createInterface({ input: process.stdin }).on('line', text => {
      const { id } = JSON.parse(text);
      if (id === 1) reply({ id, result: {} });
      if (id === 2) reply({ id, result: { rateLimits: { primary: { usedPercent: 12, windowDurationMins: 300 } } } });
    });
    break;
  default:
    process.stdin.resume();
    process.stdin.on('end', () => {
      reply({ type: 'item.completed', item: { type: 'agent_message', text: 'fixture reply' } });
      setTimeout(() => {}, 30000);
    });
}
