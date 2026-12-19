#include <assert.h>
#include "FBRawTapViewport.h"

int main(void)
{
  FBRawTapViewport viewport;
  assert(FBRawTapViewportFromPixels(828, 1792, 2, &viewport));
  assert(viewport.width == 414 && viewport.height == 896);
  assert(FBRawTapViewportFromPixels(1170, 2532, 3, &viewport));
  assert(viewport.width == 390 && viewport.height == 844);
  assert(!FBRawTapViewportFromPixels(1792, 828, 2, &viewport));
  assert(!FBRawTapViewportFromPixels(827, 1792, 2, &viewport));
  assert(!FBRawTapViewportFromPixels(0, 1792, 2, &viewport));
  assert(!FBRawTapViewportFromPixels(828, 1792, 0, &viewport));
  assert(!FBRawTapViewportFromPixels(828, 1792, NAN, &viewport));
  return 0;
}
