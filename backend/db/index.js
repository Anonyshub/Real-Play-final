'use strict';
const { Repo, RepoError } = require('./repo');

function createRepo(options = {}) {
  const backend = options.backend || process.env.DATA_BACKEND || 'firestore';
  if (backend === 'memory') {
    const { MemoryDriver } = require('./driver-memory');
    return new Repo(new MemoryDriver());
  }
  const { FirestoreDriver } = require('./driver-firestore');
  return new Repo(new FirestoreDriver());
}

module.exports = { createRepo, Repo, RepoError };
