const { releaseDirectory, signingOptions } = require('./sign-windows-release.cjs')

const { thumbprint, timestamp } = signingOptions()

module.exports = {
  extends: './electron-builder.yml',
  directories: { output: releaseDirectory(process.env.AETHER_WIN_RELEASE_OUTPUT) },
  win: {
    target: [{ target: 'nsis', arch: ['x64'] }],
    forceCodeSigning: true,
    signExecutable: true,
    azureSignOptions: null,
    signtoolOptions: {
      certificateSha1: thumbprint,
      signingHashAlgorithms: ['sha256'],
      rfc3161TimeStampServer: timestamp,
      sign: './scripts/sign-windows-release.cjs'
    }
  }
}
