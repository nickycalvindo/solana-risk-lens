'use strict';

const { createServer } = require('../server');

const server = createServer();

module.exports = (req, res) =>
  new Promise((resolve) => {
    res.once('finish', resolve);
    res.once('close', resolve);
    server.emit('request', req, res);
  });
