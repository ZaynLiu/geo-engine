// 发布包目录,按依赖顺序排列(被依赖的在前;all(@geodive/all)是前三者的单文件合集,放最后)。打包、改版本、发布都以此为准。
export const PACKAGES = ["data", "core", "three", "all"];
