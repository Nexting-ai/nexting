#import "ObjCExceptionCatcher.h"

@implementation ObjCExceptionCatcher

+ (NSException *)catchException:(NS_NOESCAPE void (^)(void))block {
    @try {
        block();
        return nil;
    } @catch (NSException *exception) {
        return exception;
    }
}

@end
