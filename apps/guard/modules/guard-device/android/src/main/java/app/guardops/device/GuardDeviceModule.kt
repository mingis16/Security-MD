package app.guardops.device

import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.security.keystore.StrongBoxUnavailableException
import android.util.Base64
import com.google.android.play.core.integrity.IntegrityManagerFactory
import com.google.android.play.core.integrity.IntegrityTokenRequest
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.face.FaceDetection
import com.google.mlkit.vision.face.FaceDetectorOptions
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.Signature
import java.security.spec.ECGenParameterSpec

/**
 * Guard app device security (spec §9.3–9.5):
 * - A hardware-backed EC P-256 key in the Android Keystore (StrongBox when the phone has it). The
 *   private key never leaves the secure hardware; we only export the public key (X.509 SPKI DER).
 * - ECDSA-SHA256 signatures over event payloads (DER, as the server expects).
 * - The monotonic clock (elapsedRealtime: keeps counting in deep sleep, can't be changed by the user)
 *   and the boot count, so offline events can be dated by the server.
 * - On-device face checks for the liveness challenge (ML Kit, unbundled model from Play services).
 * - Play Integrity tokens for a server-given nonce (D-040). Google's answer is opaque here: only the
 *   server can decode and judge it.
 */
class GuardDeviceModule : Module() {
  private val keystore: KeyStore by lazy { KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) } }

  override fun definition() = ModuleDefinition {
    Name("GuardDevice")

    Function("hasKey") { alias: String ->
      keystore.containsAlias(alias)
    }

    AsyncFunction("generateKey") { alias: String ->
      if (keystore.containsAlias(alias)) keystore.deleteEntry(alias)
      val hardware = generate(alias, strongBox = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P)
      mapOf("publicKey" to publicKey(alias), "strongBox" to hardware)
    }

    Function("getPublicKey") { alias: String ->
      if (keystore.containsAlias(alias)) publicKey(alias) else null
    }

    AsyncFunction("sign") { alias: String, data: String ->
      val entry = keystore.getEntry(alias, null) as? KeyStore.PrivateKeyEntry
        ?: throw CodedException("ERR_NO_KEY", "No device key: activate the app again", null)
      val s = Signature.getInstance("SHA256withECDSA")
      s.initSign(entry.privateKey)
      s.update(data.toByteArray(Charsets.UTF_8))
      Base64.encodeToString(s.sign(), Base64.NO_WRAP)
    }

    Function("deleteKey") { alias: String ->
      if (keystore.containsAlias(alias)) keystore.deleteEntry(alias)
    }

    Function("elapsedRealtime") {
      SystemClock.elapsedRealtime().toDouble()
    }

    Function("bootId") {
      val count = Settings.Global.getInt(appContext.reactContext?.contentResolver, Settings.Global.BOOT_COUNT, -1)
      if (count >= 0) {
        "bc:$count"
      } else {
        // Very old/odd phones: boot time to the minute (changes only if the clock jumps a lot).
        "bt:${(System.currentTimeMillis() - SystemClock.elapsedRealtime()) / 60_000}"
      }
    }

    AsyncFunction("requestIntegrityToken") { nonce: String, cloudProjectNumber: Double, promise: Promise ->
      val context = appContext.reactContext
      if (context == null) {
        promise.reject(CodedException("ERR_NO_CONTEXT", "App not ready", null))
        return@AsyncFunction
      }
      val request = IntegrityTokenRequest.builder()
        .setNonce(nonce)
        .apply { if (cloudProjectNumber > 0) setCloudProjectNumber(cloudProjectNumber.toLong()) }
        .build()
      try {
        IntegrityManagerFactory.create(context.applicationContext)
          .requestIntegrityToken(request)
          .addOnSuccessListener { r -> promise.resolve(r.token()) }
          .addOnFailureListener { e ->
            // No Play services, no network, too many calls…: the server records "could not check".
            promise.reject(CodedException("ERR_INTEGRITY", e.message ?: "Integrity check unavailable", e))
          }
      } catch (e: Exception) {
        promise.reject(CodedException("ERR_INTEGRITY", e.message ?: "Integrity check unavailable", e))
      }
    }

    AsyncFunction("detectFaces") { uri: String, promise: Promise ->
      val context = appContext.reactContext
      if (context == null) {
        promise.reject(CodedException("ERR_NO_CONTEXT", "App not ready", null))
        return@AsyncFunction
      }
      val image = try {
        InputImage.fromFilePath(context, Uri.parse(uri))
      } catch (e: Exception) {
        promise.reject(CodedException("ERR_IMAGE", "Could not read the photo", e))
        return@AsyncFunction
      }
      val options = FaceDetectorOptions.Builder()
        .setPerformanceMode(FaceDetectorOptions.PERFORMANCE_MODE_FAST)
        .setClassificationMode(FaceDetectorOptions.CLASSIFICATION_MODE_ALL)
        .setMinFaceSize(0.25f)
        .build()
      val detector = FaceDetection.getClient(options)
      detector.process(image)
        .addOnSuccessListener { faces ->
          promise.resolve(
            faces.map { f ->
              mapOf(
                "yaw" to f.headEulerAngleY.toDouble(),
                "roll" to f.headEulerAngleZ.toDouble(),
                "leftEyeOpen" to f.leftEyeOpenProbability?.toDouble(),
                "rightEyeOpen" to f.rightEyeOpenProbability?.toDouble(),
                "smiling" to f.smilingProbability?.toDouble(),
                "width" to (f.boundingBox.width().toDouble() / image.width.toDouble()),
              )
            },
          )
          detector.close()
        }
        .addOnFailureListener { e ->
          promise.reject(CodedException("ERR_FACE", "Face check failed", e))
          detector.close()
        }
    }
  }

  /** Returns true when the key ended up in StrongBox (a separate secure chip). */
  private fun generate(alias: String, strongBox: Boolean): Boolean {
    val spec = KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN)
      .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
      .setDigests(KeyProperties.DIGEST_SHA256)
    if (strongBox && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) spec.setIsStrongBoxBacked(true)
    val kpg = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, ANDROID_KEYSTORE)
    return try {
      kpg.initialize(spec.build())
      kpg.generateKeyPair()
      strongBox
    } catch (e: Exception) {
      if (!strongBox || !isStrongBoxMissing(e)) throw e
      generate(alias, strongBox = false)
    }
  }

  private fun isStrongBoxMissing(e: Exception): Boolean =
    Build.VERSION.SDK_INT >= Build.VERSION_CODES.P &&
      (e is StrongBoxUnavailableException || e.cause is StrongBoxUnavailableException)

  private fun publicKey(alias: String): String =
    Base64.encodeToString(keystore.getCertificate(alias).publicKey.encoded, Base64.NO_WRAP)

  companion object {
    private const val ANDROID_KEYSTORE = "AndroidKeyStore"
  }
}
