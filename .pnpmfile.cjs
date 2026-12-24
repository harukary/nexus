module.exports = {
  hooks: {
    readPackage(pkg) {
      if (pkg.name === '@anthropic-ai/claude-agent-sdk') {
        // Session utilities use the SDK's Zod 4 contract. Install it privately so
        // nexus's existing Zod 3 schemas do not become this package's peer.
        pkg.dependencies = { ...pkg.dependencies, zod: pkg.peerDependencies.zod };
        delete pkg.peerDependencies.zod;
      }
      return pkg;
    }
  }
};
