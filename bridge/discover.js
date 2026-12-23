'use strict';

// CLI: discover Just Scan bridges advertising _justscan._tcp on the local network.
const { discoverBridges } = require('./server');

discoverBridges(3000).then(found => {
    if (!found.length) {
        console.log('No Just Scan Bridge found on this network. Start the desktop app or bridge/server.js on the target PC.');
        return;
    }
    found.forEach(f => {
        console.log('- ' + f.name + ' -> ' + (f.urls.join(', ') || ('port ' + f.port)));
    });
}).catch(err => {
    console.error('Discovery failed:', err.message);
    process.exit(1);
});
