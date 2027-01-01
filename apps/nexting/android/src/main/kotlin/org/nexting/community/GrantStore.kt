package org.nexting.community

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import java.io.File
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** One paired computer per installation. The app hides the bearer token
 * from UI state, backup, external storage and the WebView's disk cache. */
internal class GrantStore(context: Context) {
    private val file = AtomicFile(File(context.noBackupFilesDir, "grant.v1"))
    private val alias = context.packageName + ".grant.v1"
    private val keyStore get() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    fun read(): Grant? {
        if (!file.baseFile.exists()) return null
        val bytes = file.readFully()
        require(bytes.size in 29..131072)
        val key = requireNotNull(keyStore.getKey(alias, null) as? SecretKey)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, bytes, 0, 12))
        cipher.updateAAD(alias.toByteArray())
        return Grant.saved(cipher.doFinal(bytes, 12, bytes.size - 12).decodeToString())
    }

    fun save(grant: Grant) {
        check(!file.baseFile.exists())
        val spec = KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build()
        val key = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
            init(spec)
            generateKey()
        }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key)
        cipher.updateAAD(alias.toByteArray())
        check(cipher.iv.size == 12)
        val sealed = cipher.iv + cipher.doFinal(grant.serialized.toByteArray())
        val output = file.startWrite()
        try {
            output.write(sealed)
            file.finishWrite(output)
        } catch (error: Exception) {
            file.failWrite(output)
            throw error
        }
        check(read()?.serialized == grant.serialized)
    }

    fun remove() {
        file.delete()
        check(!file.baseFile.exists())
        val store = keyStore
        if (store.containsAlias(alias)) store.deleteEntry(alias)
    }
}
