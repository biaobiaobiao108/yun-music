declare namespace LX {
  namespace Dislike {
    interface DislikeMusicInfo {
      name: string
      singer: string
    }

    type DislikeRules = string

    interface DislikeInfo {
      names: Set<string>
      musicNames: Set<string>
      singerNames: Set<string>
      rules: DislikeRules
    }
  }
}
