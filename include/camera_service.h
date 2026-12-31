#pragma once
#include <esp_camera.h>

namespace CameraService {
  void init();
  bool isReady();
  camera_fb_t* capture();
  void release(camera_fb_t* fb);
}
