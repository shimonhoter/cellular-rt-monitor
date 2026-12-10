package com.cellular.rtmonitor

import android.content.Context
import android.hardware.GeomagneticField
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager

/**
 * Compass azimuth (degrees clockwise from TRUE north) of the direction the phone points at.
 * The phone is assumed to be in portrait (the activity is locked to portrait).
 *  - held flat / tilted: the top edge of the screen (the screen's long axis) is the pointing direction;
 *  - held upright (top edge more than ~55° above the horizon): the back of the phone (camera direction) is used,
 *    like a camera/AR compass, because the top edge then points at the sky.
 * The magnetic azimuth from the rotation-vector sensor is corrected by the local magnetic declination.
 */
class CompassTracker(ctx: Context, private val onUpdate: (azimuth: Double, tiltDeg: Double, mode: String, accuracy: Int, yawRateDps: Double, fieldRatio: Double) -> Unit) : SensorEventListener {

    private val sm = ctx.getSystemService(Context.SENSOR_SERVICE) as SensorManager
    private val sensor: Sensor? = sm.getDefaultSensor(Sensor.TYPE_ROTATION_VECTOR)
    private val gyro: Sensor? = sm.getDefaultSensor(Sensor.TYPE_GYROSCOPE)
    private val mag: Sensor? = sm.getDefaultSensor(Sensor.TYPE_MAGNETIC_FIELD)
    private var running = false
    private var backMode = false
    // yaw rate (deg/s about the vertical axis) and measured / expected magnetic field strength, used to qualify drive calibration samples
    private var yawSum = 0.0
    private var yawN = 0
    @Volatile private var fieldRatio = 0.0
    private var expectedUt = 0.0
    private var gx = 0.0
    private var gy = 0.0
    private var gz = 0.0
    private var sx = 0.0
    private var sy = 0.0
    private var lastMode = ""
    private var lastPush = 0L
    private var accuracy = SensorManager.SENSOR_STATUS_UNRELIABLE
    private var declination = 0.0
    private var declinationAt = 0L
    private val rot = FloatArray(9)

    fun isAvailable() = sensor != null
    fun isRunning() = running

    @Volatile private var foreground = true

    fun start(): Boolean {
        if (sensor == null) return false
        if (!running) {
            sx = 0.0; sy = 0.0; lastMode = ""
            running = sm.registerListener(this, sensor, SensorManager.SENSOR_DELAY_GAME)
            gyro?.let { sm.registerListener(this, it, SensorManager.SENSOR_DELAY_GAME) }
            mag?.let { sm.registerListener(this, it, SensorManager.SENSOR_DELAY_GAME) }
        }
        return running
    }

    /**
     * The sensor stays registered while the app is in the background (the fusion keeps its heading estimate, so a calibration
     * made earlier still holds after the app is minimized and reopened). In the background it runs at a slower rate and
     * nothing is pushed to the UI.
     */
    fun setForeground(fg: Boolean) {
        foreground = fg
        if (running && sensor != null) {
            val rate = if (fg) SensorManager.SENSOR_DELAY_GAME else SensorManager.SENSOR_DELAY_UI
            sm.registerListener(this, sensor, rate)   // re-registering only changes the rate
            gyro?.let { sm.registerListener(this, it, rate) }
            mag?.let { sm.registerListener(this, it, rate) }
        }
    }

    fun stop() {
        if (running) { sm.unregisterListener(this); running = false }
    }

    private fun currentDeclination(): Double {
        val now = System.currentTimeMillis()
        if (now - declinationAt > 60_000) {
            declinationAt = now
            val lat = RecorderHub.lastLat ?: 31.5
            val lon = RecorderHub.lastLon ?: 35.0
            try {
                val gf = GeomagneticField(lat.toFloat(), lon.toFloat(), 0f, now)
                declination = gf.declination.toDouble()
                expectedUt = gf.fieldStrength.toDouble() / 1000.0          // nT -> uT
            } catch (_: Exception) { declination = 0.0 }
        }
        return declination
    }

    override fun onSensorChanged(e: SensorEvent) {
        if (e.sensor.type == Sensor.TYPE_GYROSCOPE) {
            gx = e.values[0].toDouble(); gy = e.values[1].toDouble(); gz = e.values[2].toDouble()
            // rotation rate about the world's vertical axis = angular velocity projected on "up" expressed in device axes (rot row 3)
            val yaw = Math.toDegrees(gx * rot[6] + gy * rot[7] + gz * rot[8])
            yawSum += yaw; yawN++                      // averaged, not peak: road vibration and hand tremor must not look like a turn
            return
        }
        if (e.sensor.type == Sensor.TYPE_MAGNETIC_FIELD) {
            currentDeclination()
            val b = Math.sqrt((e.values[0] * e.values[0] + e.values[1] * e.values[1] + e.values[2] * e.values[2]).toDouble())
            fieldRatio = if (expectedUt > 1.0) b / expectedUt else 0.0
            return
        }
        SensorManager.getRotationMatrixFromVector(rot, e.values)
        // rot maps device -> world (X east, Y north, Z up); columns are the device axes expressed in the world frame
        val topUp = rot[7].toDouble()                       // vertical component of the device Y axis (top edge)
        backMode = if (backMode) topUp > 0.72 else topUp > 0.82            // hysteresis: no flapping between the two axes near the threshold
        val useBack = backMode
        val east = if (useBack) -rot[2].toDouble() else rot[1].toDouble()
        val north = if (useBack) -rot[5].toDouble() else rot[4].toDouble()
        val n = Math.hypot(east, north)
        if (n < 1e-3) return
        val mode = if (useBack) "back" else "top"
        if (mode != lastMode) { sx = east / n; sy = north / n; lastMode = mode }   // axis changed: restart the smoothing
        else { sx = sx * 0.8 + east / n * 0.2; sy = sy * 0.8 + north / n * 0.2 }
        if (!foreground) return                              // keep filtering, do not wake the UI
        val now = System.currentTimeMillis()
        if (now - lastPush < 100) return
        lastPush = now
        val magnetic = Math.toDegrees(Math.atan2(sx, sy))
        val trueAz = ((magnetic + currentDeclination()) % 360 + 360) % 360
        val yaw = if (yawN > 0) yawSum / yawN else 0.0; yawSum = 0.0; yawN = 0     // mean yaw rate since the previous push (~0.1 s)
        onUpdate(trueAz, Math.toDegrees(Math.asin(topUp.coerceIn(-1.0, 1.0))), mode, accuracy, yaw, fieldRatio)
    }

    override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) { this.accuracy = accuracy }
}
