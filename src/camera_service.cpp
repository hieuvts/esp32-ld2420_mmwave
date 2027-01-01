#include "camera_service.h"
#include <Arduino.h>

namespace {
  // AI-Thinker ESP32-CAM OV2640 pinout (none conflict with GPIO2, GPIO4, GPIO14, GPIO15)
  constexpr int PWDN_GPIO_NUM  = 32;
  constexpr int RESET_GPIO_NUM = -1;
  constexpr int XCLK_GPIO_NUM  = 0;
  constexpr int SIOD_GPIO_NUM  = 26;
  constexpr int SIOC_GPIO_NUM  = 27;

  constexpr int Y9_GPIO_NUM    = 35;
  constexpr int Y8_GPIO_NUM    = 34;
  constexpr int Y7_GPIO_NUM    = 39;
  constexpr int Y6_GPIO_NUM    = 36;
  constexpr int Y5_GPIO_NUM    = 21;
  constexpr int Y4_GPIO_NUM    = 19;
  constexpr int Y3_GPIO_NUM    = 18;
  constexpr int Y2_GPIO_NUM    = 5;
  constexpr int VSYNC_GPIO_NUM = 25;
  constexpr int HREF_GPIO_NUM  = 23;
  constexpr int PCLK_GPIO_NUM  = 22;

  bool cameraReady = false;

  camera_config_t makeConfig() {
    camera_config_t config = {};
    config.ledc_channel = LEDC_CHANNEL_0;
    config.ledc_timer   = LEDC_TIMER_0;
    config.pin_d0       = Y2_GPIO_NUM;
    config.pin_d1       = Y3_GPIO_NUM;
    config.pin_d2       = Y4_GPIO_NUM;
    config.pin_d3       = Y5_GPIO_NUM;
    config.pin_d4       = Y6_GPIO_NUM;
    config.pin_d5       = Y7_GPIO_NUM;
    config.pin_d6       = Y8_GPIO_NUM;
    config.pin_d7       = Y9_GPIO_NUM;
    config.pin_xclk     = XCLK_GPIO_NUM;
    config.pin_pclk     = PCLK_GPIO_NUM;
    config.pin_vsync    = VSYNC_GPIO_NUM;
    config.pin_href     = HREF_GPIO_NUM;
    config.pin_sccb_sda = SIOD_GPIO_NUM;
    config.pin_sccb_scl = SIOC_GPIO_NUM;
    config.pin_pwdn     = PWDN_GPIO_NUM;
    config.pin_reset    = RESET_GPIO_NUM;
    config.xclk_freq_hz = 20000000;
    config.pixel_format = PIXFORMAT_JPEG;
    config.grab_mode    = CAMERA_GRAB_WHEN_EMPTY;
    config.fb_count     = 1;

    if (psramFound()) {
      config.frame_size   = FRAMESIZE_VGA; // 640x480
      config.jpeg_quality = 12;
      config.fb_location  = CAMERA_FB_IN_PSRAM;
    } else {
      config.frame_size   = FRAMESIZE_QVGA; // 320x240
      config.jpeg_quality = 15;
      config.fb_location  = CAMERA_FB_IN_DRAM;
    }
    return config;
  }

  // On AI-Thinker ESP32-CAM, driving GPIO32 (PWDN) HIGH disables the OV2640's
  // onboard 1.2V/2.8V LDOs, cutting idle camera power and heat between manual captures.
  void drivePwdnHigh() {
    pinMode(PWDN_GPIO_NUM, OUTPUT);
    digitalWrite(PWDN_GPIO_NUM, HIGH);
  }

  void powerDown() {
    esp_camera_deinit();
    drivePwdnHigh();
  }
}

void CameraService::init() {
  camera_config_t config = makeConfig();
  esp_err_t err = esp_camera_init(&config);
  if (err != ESP_OK) {
    cameraReady = false;
    drivePwdnHigh();
    Serial.printf("[Camera] Init failed (0x%x) — continuing without camera.\n", err);
    return;
  }

  cameraReady = true;
  powerDown();
  Serial.printf("[Camera] OV2640 detected (%s, PSRAM=%s) — powered down until /api/capture.\n",
                psramFound() ? "VGA 640x480" : "QVGA 320x240",
                psramFound() ? "yes" : "no");
}

bool CameraService::isReady() {
  return cameraReady;
}

camera_fb_t* CameraService::capture() {
  if (!cameraReady) {
    return nullptr;
  }

  camera_config_t config = makeConfig();
  esp_err_t err = esp_camera_init(&config);
  if (err != ESP_OK) {
    Serial.printf("[Camera] Wake failed (0x%x)\n", err);
    drivePwdnHigh();
    return nullptr;
  }

  // Discard 2 warm-up frames so auto-exposure/AWB settles after cold power-on.
  for (int i = 0; i < 2; i++) {
    camera_fb_t* warm = esp_camera_fb_get();
    if (warm) {
      esp_camera_fb_return(warm);
    }
  }

  camera_fb_t* fb = esp_camera_fb_get();
  if (!fb) {
    powerDown();
    return nullptr;
  }
  return fb;
}

void CameraService::release(camera_fb_t* fb) {
  if (fb) {
    esp_camera_fb_return(fb);
  }
  powerDown();
}
